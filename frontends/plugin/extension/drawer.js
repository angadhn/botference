// drawer.js — the right-side annotation drawer, entirely inside a shadow root.
//
// Nothing in here talks to the network or the DOM of the page; content.js owns
// both and hands this file (a) page records to render and (b) callbacks to call.
// Everything visual lives in drawer.css, linked into the shadow root — so page
// CSS cannot reach in and drawer CSS cannot leak out.
//
// Exposed as window.BFPDrawer (classic script, isolated content-script world).
//
//   const d = BFPDrawer.create({ hostname, cssUrl, katexCssUrl, theme,
//                                capabilities, on… });
//   d.mount(); d.setPage(record); d.open('comments');
//
// `d.setAuthor(handle)` tells the drawer who the READER is on this companion.
// It matters now that a page's messages can come from any number of handles (a
// shared companion): "my message" — the one with the ✎ on it — is the one whose
// author matches this, and every other handle simply gets its own colour.
//
// `capabilities` is what content.js's site adapter says this page can do
// (default {highlights:true}). With {highlights:false} — Google Docs, whose
// text is painted to a canvas — the drawer opens on Page chat whatever the
// per-site memory says, and the Comments tab stays visible but inert.
//
// `reviewHost` ({hosts, pageOwns}) is the other, narrower switch: a page that
// carries the review engine's OWN commenting UI (content.js's marker). Two
// selection UIs must never fight over one drag, so exactly one of them is
// live — and with the plugin installed the DEFAULT is ours: Discuss keeps the
// margin and content.js puts the page's own selection pill away. The Comments
// tab says so in one quiet line and offers the reader the other choice ("use
// the page's own commenting" → `onPageComments(true)`), which content.js
// persists per page and hands back through `setReviewHost`. With `pageOwns`
// set, Discuss stands down instead: no pill, no new threads — and nothing else
// changes, because Page chat, the archive, the tasks card, send-review and
// every thread already on the page carry on either way.
//
// Callbacks (all optional, all may return a Promise):
// Sending is OPTIMISTIC: the message appears in its thread and the composer
// empties before onSave/onReply is even called (they are slow — they re-read
// the page and may attach a document). Both may answer:
//   {ok:true, queued, position,   normal; the bots were summoned or not.
//    wait}                        `wait` is WHY nothing has started yet —
//                                 'bridge_starting' (the agents are being
//                                 woken), 'busy' (this page's own earlier
//                                 turn still has the floor), 'pool_busy'
//                                 (every agent busy, the cap reached) or
//                                 'project_busy' (another page of the same
//                                 project) — with `wait_detail` saying who or
//                                 how many — and decides the words on the
//                                 spinning wait line. Absent = under way.
//   {ok:true, reason:'…'}         saved, but the bots will NOT run for this
//                                 sender (a guest, or --no-agents) — shown at
//                                 the composer, nothing rolled back
//   {ok:true, deduped:true}       the companion already had this message; the
//                                 caller must have reconciled it idempotently
//   {ok:false, error:'…'}         the pending message stays on screen with a
//                                 retry and a discard
//
//   onSave({quote,prefix,suffix,text,route})  new anchored thread committed
//   onCancelNew()                       the pending new-thread card dismissed
//   onReply(threadId, text, route)      threadId '__page__' = page chat
//     `route` is the composer pill: 'none'|'claude'|'codex'|
//     'all' — who this message is for when its words tag nobody
//   onEdit(threadId, ts, text)
//   onDelete(threadId, ts|null)         null ts = delete the whole thread
//   onResolve(threadId, resolved)       file a thread / put it back →
//                                       {ok, thread, summarizing}
//   onNotDone(threadId)                 the reader disagreeing that a thread
//                                       is handled: out of "Ready for review"
//                                       and back into the open list → {ok,
//                                       thread}. There is no onAddressed:
//                                       marking a thread ready is what a bot's
//                                       reply landing in it does, server-side,
//                                       and is never a click.
//   onSetMark(threadId, 'strike'|'highlight')
//                                       the mark, changed after the fact: a
//                                       thread that was discussed into being a
//                                       deletion becomes one, and back → {ok,
//                                       thread}   (POST /mark)
//   onStrikeFrom(threadId, note, fromMsg)
//                                       a bot suggested the passage should come
//                                       out and the reader agreed. `fromMsg` is
//                                       the ts of the reply whose chip they
//                                       clicked — both bots may suggest, and
//                                       the record has to say which one was
//                                       taken. Mints a
//                                       SEPARATE strikeout on the same passage
//                                       in the reader's name — this thread is
//                                       not touched, so it can be deleted
//                                       afterwards → {ok, thread, deduped}
//                                       (POST /strike-from)
//   onSummarize(threadId)               ask the agents to write a filed
//                                       thread's paragraph again → {ok}
//   onTick(threadId, ts, index, checked) a checkbox in a bot's markdown
//                                        checklist was clicked; index is its
//                                        0-based ordinal in that message
//                                        → {ok, text}   (POST /tick) — `text`
//                                        is the message's authoritative new
//                                        body and replaces the optimistic tick
//   onRun(target, ts, author, block)    a ```python block's Run button was
//                                        pressed; `block` is its 0-based
//                                        ordinal among the fenced blocks of
//                                        that message → {ok, run:{…}} (POST
//                                        /run). Nothing executable is sent —
//                                        the companion takes the code out of
//                                        the message it already holds.
//   onRunCancel(target, ts, author, block) stop that run  (POST /run-cancel)
//   onRunFigure(target, run_id, name)   → {ok, data_url}  (GET /run-figure) —
//                                        a figure is owner-only, so its bytes
//                                        come through the background worker
//                                        rather than as an <img src>
//   onExport(mode)                      → {ok, path} to show in the footbar
//                                         mode: 'all' | 'comments'
//   onPages()                           → {ok, index:{pageKey:{url,title,threads,
//                                         has_session,kind,tags,updated_at}}}
//                                         (GET /index) — `kind` is what sort of
//                                         document it is (article|pdf|gdocs) and
//                                         `tags` what the reader filed it under;
//                                         both are what the list filters by
//   onRenamePage(url, title)            → {ok, title}   (POST /rename-page) —
//                                         owner only; '' puts the page's own
//                                         name back
//   onTagPage(url, tags)                → {ok, tags}     (POST /tag-page) —
//                                         owner only; the companion normalises
//   onOpenPage(url)                     → {ok}  open/focus a tab at that page
//   onLibrary()                         → {ok, page|null}   the library record
//                                         (GET /page on the reserved url).
//                                         page:null = nothing said in it yet
//   onLibraryReply(text, route)         → same answers as onReply — it IS a
//                                         reply, on a page nobody is standing
//                                         on, so the url travels instead of
//                                         being assumed
//   onExportPage(url, mode)             → {ok, path}   (POST /export {url, mode})
//   onExportStudio(mode)                → {ok, text, left_out?, warning?, gaps?}
//                                         (POST /export-studio) the page as
//                                         markdown for Blygger Studio, RETURNED
//                                         for the drawer to copy; nothing is
//                                         written and nothing leaves the machine
//   onExportResponse(response)          → {ok}  (POST /export-response) whether the
//                                         exported note is a response to this
//                                         page: 'response' | 'not-a-response'
//   onBlygCheck()                       → {ok, status, site?, item?, reason?}
//                                         (POST /blyg) is this page a Blygger
//                                         post? asked once per page
//   onDeletePage(url)                   → {ok, session_deleted, current}
//                                         (POST /delete-page) — `current` says
//                                         the deleted page is the one we are on
//   onInterrupt()
//   onTranscribeStatus()                → {ok, model} | {ok:false, reason}  (GET /transcribe)
//                                         can this machine turn speech into
//                                         text? {ok:false, unavailable:true,
//                                         reason} makes the mic buttons dimmed
//                                         but pressable: a tap shows `reason`
//   onTranscribe({audio_b64, mime})     → {ok, text, seconds} | {ok:false,error}
//                                         (POST /transcribe) one recorded clip,
//                                         as base64 JSON (the background worker
//                                         only carries JSON, not a Blob)
//   onJump(threadId)                    quote clicked: scroll page to highlight
//   onFocus(threadId|null)              card focused/blurred: tint the highlight
//   onModels()                          → {ok, current, options, status, bridge,
//                                            effort, verbosity, keys}    (GET /models)
//                                         keys: {claude:'set'|'unset', codex:…,
//                                         modes:{…}} — status, never key material
//   onSetModel(agent, model)            → {ok, queued}                    (POST /model)
//   onSetEffort(agent, level)           → {ok, queued} | {ok:false,error} (POST /effort)
//   onSetKeyMode(agent, mode)           → {ok, applies} | {ok:false,error}  (POST /key-mode)
//   onAccounts()                        → {ok, accounts:{claude:[…],codex:[…]}} (GET /accounts, owner only)
//   onSetAccount(agent, id)             → {ok, applies, accounts}           (POST /account)
//   onOpenOptions(agent|null)           → {ok}  open the extension's OWN options
//                                         page, optionally asking it to focus one
//                                         agent's key field. The only key
//                                         affordance the drawer has: a key is
//                                         never typed in here (see SPEC.md — this
//                                         panel renders inside the page you are
//                                         reading, and its DOM is that page's)
//   onSetVerbosity(level)               → {ok, queued} | {ok:false,error} (POST /verbosity)
//   onSetFirstReply(first)              → {ok} | {ok:false,error} (POST /first-reply)
//                                         level: 'short'|'long'
//   onRelay(agent)                      → {ok, queued} | {ok:false,error} (POST /relay)
//                                         agent: 'claude'|'codex'|'both'
//   onConfirmRoot(confirm)              the one-time "is <root> your council?"
//                                        answer  (POST /council-root) — a NO is
//                                        kept as firmly as a yes
//   onProjectSessions()                 → {ok, sessions:[{session_id,title,
//                                          updated_at,entry_count}], current}
//                                        (GET /project-sessions) — the chats
//                                        this project already has
//   onOpenSession(sid|null)             → {ok, session_id}  (POST /project-chat)
//                                        stand this page in that chat; null
//                                        starts a fresh one
//   onPageChatNew()                     → {ok, archived}  (POST /page-chat-new)
//                                        set THIS page's chat aside and leave
//                                        it standing in none, so the next turn
//                                        starts a fresh one. The comments are
//                                        not touched. On a project artifact
//                                        page the companion delegates to the
//                                        /project-chat new path, so the archive
//                                        bar's behaviour there is unchanged
//   onPageChatArchive()                 → {ok, archive:[{index, session_id,
//                                          title, first, archived_at, count}]}
//                                        (GET /page-chat-archive) — the chats
//                                        set aside on this page, oldest first,
//                                        without their messages
//   onPageChatOpen(index)               → {ok, session_id} (POST /page-chat-open)
//                                        stand this page back in an archived
//                                        chat; the one it replaces is filed in
//                                        the same motion
//   onSendReview()                      → {ok, sent, omitted, total, queued,
//                                          threads:[id], reason}
//                                          | {ok:false, error}
//                                        (POST /send-review) — hand every OPEN
//                                        comment thread on this page to the
//                                        bots as a ROUND: one preamble turn in
//                                        page chat, then one turn per thread,
//                                        each answered IN that thread — and,
//                                        on a page with no draft behind it, a
//                                        wrap-up turn last. `queued`
//                                        counts the turns; `threads` names the
//                                        ones with a turn coming. The companion
//                                        writes every word of it; nothing is
//                                        resolved by it
//   onContinueInCouncil()               → {ok, url, session_id, reused,
//                                          project_id, project_title}
//                                          | {ok:false, error}
//                                        (POST /continue-in-council) — COPY this
//                                        page's chat and its margin comments
//                                        into the reader's council as a chat of
//                                        its own; `url` opens it in the council
//                                        web UI. The page keeps its chat and no
//                                        bot is summoned
//   onCreateProject(title, root, why)   → {ok, id, title, filed:[…]}
//                                        (POST /project-create) — start a NEW
//                                        council project and file this page in
//                                        it. Reached two ways and both of them
//                                        are the reader's: the picker's last
//                                        row, and a bot's `file-in: new "…"`
//                                        offer drawn as a chip
//   onMakeArtifact(root, id, brief)     → {ok, route, queued, reason}
//                                        (POST /make-artifact) — one turn in
//                                        that project's lane, which writes one
//                                        HTML page into the project's folder.
//                                        The reply lands in page chat like any
//                                        other turn; the file appears in the
//                                        artifacts strip when it exists
//   onPublish(target)                   → {ok, public_url, commit, pushed,
//                                          error} | {ok:false, error}
//                                        (POST /publish) — this project
//                                        artifact copied into the reader's own
//                                        website repo, committed and pushed.
//                                        `error` beside a commit means it is
//                                        committed and not pushed
//   onClose() / onReconnect() / onSelect()
//
// `project` (and `d.setProject(p)`) is the council project behind a PROJECT
// ARTIFACT page — a local file the reader's own council wrote, opened as a
// file: url (workspace.mjs). Null everywhere else, and where it is null
// nothing about this drawer changes. Where it is set:
//   · the header carries a second line, "part of project <name>"
//   · Page chat becomes that PROJECT's chat archive rather than one
//     conversation about one document: a bar naming the chat this page is
//     standing in, the project's other chats behind it, and "+ new"
//   · until the root's answer (`project.state`) is 'yes', the tab holds the
//     confirmation question — or, after a no, a line saying the page is left
//     alone — and nothing else: no bridge is spawned against a folder nobody
//     vouched for
// Opening a past chat is a companion-side move of the page's `session_id`,
// so what renders under the bar is an ordinary page record with an ordinary
// `page_chat` — the window, the composer and the streaming are untouched.
(function (root) {
  'use strict';

  const esc = s => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  // The `\b` matters and was missing here alone: chat.isBotAuthor and
  // anchor.isBotAuthor both have it, so "claudette" was a person to the
  // companion and to the page, and a bot to the drawer.
  const isBot = a => /^(claude|codex|gemini)\b/i.test(String(a || '').trim());

  // ---- a comment thread's status, as BOTH the drawer and the page read it --
  // One home for two rules that were written out twice (here and content.js)
  // and could drift into a card and a page that disagree. content.js reads
  // them from window.BFPDrawer, which loads first (manifest.json).
  //
  // A thread's STATUS is what every label about it says — the card's class
  // and its section, the badges on its quote, the bubble's ✓/↺, the overlap
  // chooser's row, and the paint on the page. It is ONE function over the
  // record, threadStatus, and every label reads it; nothing reads a field
  // directly to decide what to call a thread.
  //
  // The STAGE is ONE stored field, `status`, one of THREAD_STAGES:
  //   'open'     — waiting on the bots, or on nobody
  //   'ready'    — a bot has answered since the reader last wrote: "ready for
  //                review", waiting on the reader
  //   'resolved' — closed by the reader. Nothing else closes a thread.
  // The companion owns it (store.mjs setThreadStatus, THREAD_MOVES — see SPEC
  // "comment status, one field"). THIS is its twin for the optimistic redraw:
  // the same three names, the same move table, the same refusal, held to the
  // companion's by test/status.test.mjs. A record from before `status` (only
  // the old `resolved` / `addressed` flags) reads by the old rule: resolved
  // outranks ready outranks open. Nothing writes those flags any more: the
  // setter strips them from our local copy, as the companion strips them from
  // the record. threadStage is their only reader, and only when `status` is
  // missing.
  const THREAD_STAGES = Object.freeze(['open', 'ready', 'resolved']);
  const THREAD_MOVES = Object.freeze({
    open: Object.freeze(['open', 'ready', 'resolved']),
    ready: Object.freeze(['open', 'ready', 'resolved']),
    resolved: Object.freeze(['open', 'resolved']),   // a filed thread is left only by reopening
  });
  const threadMove = (from, to) =>
    THREAD_STAGES.indexOf(from) >= 0 && THREAD_STAGES.indexOf(to) >= 0 && THREAD_MOVES[from].indexOf(to) >= 0;
  const threadStage = t => (!t ? 'open'
    : THREAD_STAGES.indexOf(t.status) >= 0 ? t.status
    : t.resolved ? 'resolved' : t.addressed ? 'ready' : 'open');
  // the stage's own fields: what an optimistic move changes, and what a
  // refused one puts back exactly (threadStatusFields / restoreThreadStatus) —
  // an old record's flags included, so it is put back as it came
  const STATUS_FIELDS = ['status', 'resolved', 'resolved_at', 'resolved_by', 'addressed', 'addressed_at', 'addressed_by'];
  // THE ONE SETTER on this side — the local copy only; the companion's answer
  // replaces it. Same answers as store.setThreadStatus: { changed } or
  // { changed: false, refused }.
  function setThreadStage(t, next, by) {
    if (!t) return null;
    const from = threadStage(t);
    if (!threadMove(from, next)) return { changed: false, refused: 'this thread is filed — reopen it first' };
    if (from === next && next !== 'ready') return { changed: false };
    if (next !== 'ready') { delete t.addressed_at; delete t.addressed_by; }
    if (next !== 'resolved') { delete t.resolved_at; delete t.resolved_by; }
    if (next === 'ready' && by) t.addressed_by = String(by);
    if (next === 'resolved' && by) t.resolved_by = String(by);
    t.status = next;
    delete t.resolved; delete t.addressed;   // the old flags: `status` is the truth
    return { changed: from !== next };
  }
  // An optimistic move the companion then refused is UNDONE, not moved back:
  // the snapshot is a state the record already held, so putting it back is
  // not a move through the table (ready → resolved, refused, must return to
  // ready, which the table rightly forbids as a move).
  function threadStatusFields(t) {
    const o = {};
    for (const k of STATUS_FIELDS) if (t && t[k] !== undefined) o[k] = t[k];
    return o;
  }
  function restoreThreadStatus(t, snap) {
    if (!t) return;
    for (const k of STATUS_FIELDS) { if (snap && snap[k] !== undefined) t[k] = snap[k]; else delete t[k]; }
  }
  // `orphaned` is not a stage: any stage can be found or lost on the page. Our
  // local copy's last report has one writer too (content.js uses it).
  function setThreadOrphaned(t, on) {
    if (!t || !!t.orphaned === !!on) return false;
    t.orphaned = !!on;
    return true;
  }
  // A THREAD'S REQUEST OUT — the card head's one-click verbs (✓ / ↺ reopen,
  // "not done", highlight ⇄ strike) each wait on one round trip to the
  // companion. At most ONE is out per thread, so which one is a single named
  // value, one of THREAD_REQS, kept in D.threadReq[id] and changed only by
  // setThreadReq → the pure threadReqMove. (It was three yes/no maps,
  // D.resolving / D.addressing / D.marking, and a resolve and a "not done" on
  // the same thread could be in flight together.)
  //   'none'       — nothing out (the default; never stored)
  //   'resolving'  — ✓ or ↺ reopen          (POST /resolve)
  //   'addressing' — "not done"             (POST /addressed)
  //   'marking'    — highlight ⇄ strike     (POST /mark)
  // Moves: none → any other (a click), any other → none (the answer). A
  // second click on a thread whose request is out is refused (throws; the
  // verbs ask threadReq first and do nothing).
  const THREAD_REQS = Object.freeze(['none', 'resolving', 'addressing', 'marking']);
  const threadReqOf = v => (THREAD_REQS.indexOf(v) > 0 ? v : 'none');
  function threadReqMove(cur, next) {
    if (THREAD_REQS.indexOf(next) === -1) throw new Error('thread request: no such one ' + next);
    const from = threadReqOf(cur);
    if ((from === 'none') === (next === 'none')) throw new Error('thread request: cannot go ' + from + ' → ' + next);
    return next;
  }
  // …the MARK, its two names (THREAD_MARKS): what was done to the passage
  const THREAD_MARKS = ['highlight', 'strike'];
  const threadMark = t => (t && t.mark === 'strike' ? 'strike' : 'highlight');
  // …and whether its passage can no longer be found. The page's own live
  // answer (`local`: true / false, or null when it has not looked) outranks
  // the record's `orphaned`, which is only the last answer it reported.
  function threadStatus(t, local) {
    return {
      stage: threadStage(t),
      mark: threadMark(t),
      orphaned: local != null ? !!local : !!(t && t.orphaned),
    };
  }
  // the paint a highlight wears on the page for its stage (anchor.js
  // paintOffsets: true = green, 'ready' = amber, false = yellow)
  const stagePaint = t => ({ resolved: true, ready: 'ready', open: false })[threadStage(t)];
  const isResolvedThread = t => threadStage(t) === 'resolved';
  // THE READER'S ANSWER to "is this folder yours?" — about a council root
  // (project pages) or a site's repo (blog pages). One value with three
  // names, kept in `state` on the record the companion sends (server.mjs
  // /project-page, blog.mjs siteBase) and changed only through setRootAnswer.
  // It used to travel as two booleans (`confirmed`, `declined`), and the
  // project path set only one of them: a "No, leave this page alone" left the
  // question up, with both buttons live, until a reload.
  const ROOT_ANSWERS = Object.freeze(['unasked', 'yes', 'no']);
  const rootAnswer = x => (x && ROOT_ANSWERS.indexOf(x.state) >= 0 ? x.state : 'unasked');
  // The one setter. Refuses a value that is not one of the three, and refuses
  // going back to 'unasked' once the reader has answered (nothing un-asks a
  // question; a changed mind is a new yes or no).
  function setRootAnswer(x, next) {
    if (!x || ROOT_ANSWERS.indexOf(next) < 0) return false;
    if (next === 'unasked' && rootAnswer(x) !== 'unasked') return false;
    x.state = next;
    return true;
  }
  const isYes = x => rootAnswer(x) === 'yes';
  // A thread on words that ARRIVED where there were none — the turn-end diff's
  // insertion (`inserted`), or an older auto-thread that replaced nothing, has
  // no summary and is not a deletion. It has no "was" half to draw: the card
  // says "this passage was added", the page draws the arrival underline.
  const isInsertionThread = t => !!(t && (t.inserted
    || (t.auto && !t.prior_quote && !t.auto_summary && !t.deleted_passage)));
  // Does this device have a real keyboard? A mouse or trackpad (a fine pointer
  // that can hover) means a laptop or desktop, where Enter should SEND and
  // Shift+Enter make a new line — the convention of every chat tool. A phone or
  // tablet has neither, and there Enter is the only way to get a new line, so
  // it stays one and the Send button (or Shift+Enter) sends. Decided once: a
  // device does not change hands mid-session.
  const fineKeyboard = () => {
    try { return !!(window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches); }
    catch { return false; }
  };
  const KB = fineKeyboard();
  const KEY_HINT = KB ? 'Enter sends, Shift+Enter for a new line' : 'Enter for a new line, Shift+Enter sends';
  // A SUMMONED BUILD AGENT's card (core/botference.py _run_summon): one of the
  // bots decided what to make and handed the making to a fresh agent; its
  // card carries who summoned it, which model, how it went, and hangs under
  // the summoner's message (`parent_ts`) rather than sitting beside it.
  const isAgentCard = m => !!(m && m.author === 'agent' && m.agent && typeof m.agent === 'object');
  // ⟦route⟧ begin — the tag a message's own words carry, as a pill name.
  //
  // THREE RUNTIMES, THREE COPIES, ONE RULE. The companion has it as
  // `chat.routePrefix` (returning '@claude ' — a prefix for the wire); this
  // drawer and reader.js have it returning a bare pill name. The extension
  // cannot import from the server and the phone's script has no build step, so
  // the duplication is the same one normUrl and tagHue carry — but unlike those
  // it had no pinning test and no marker, and the three had already begun to
  // disagree. test/mentions.test.mjs now runs the same table through this copy
  // and through chat.routePrefix, and pins reader.js's source against this one.
  //
  // The rule: one bot named is that bot's, @all or both named is the room's,
  // nothing named is nothing.
  function routeWordOf(text) {
    const found = String(text || '').match(/@(claude|codex|all)\b/gi) || [];
    const tags = [];
    for (let i = 0; i < found.length; i++) {
      const h = found[i].slice(1).toLowerCase();
      if (tags.indexOf(h) === -1) tags.push(h);
    }
    if (!tags.length) return '';
    return (tags.indexOf('all') >= 0 || tags.length > 1) ? 'all' : tags[0];
  }
  // ⟦route⟧ end

  // which bot an author name is, or '' for a person. The class it returns is
  // what the per-agent type treatment hangs off (drawer.css --font-claude /
  // --font-codex), so colour and typeface are decided by the same rule.
  function agentOf(name) {
    const a = String(name || '').toLowerCase().trim();
    return a.startsWith('claude') ? 'claude' : a.startsWith('codex') ? 'codex'
      : a.startsWith('gemini') ? 'gemini' : '';
  }

  // ---- notes and bot discussions: the Comments tab's pill row --------------
  // A comment thread is one of two things: a NOTE the reader left for
  // themselves, or a DISCUSSION WITH THE BOTS. Which one is never stored — it
  // is read off the thread every time, by threadKind and nothing else, so a
  // note that is edited to call a bot, or that a bot answers, is a bot
  // discussion the moment the record says so, and nobody files anything.
  //
  // 'bots' when any message in the thread is a bot's (its words, its tool
  // narration, or a summoned agent's card), or any of the people's messages
  // summons one — an @claude / @codex / @all in its words (routeWordOf, the
  // same rule the pill row reads) or a bot `route` the companion stamped on it
  // when a pill addressed it instead. 'note' otherwise.
  const THREAD_KINDS = Object.freeze(['note', 'bots']);
  const BOT_ROUTE = /^@?(claude|codex|gemini|all)$/i;
  function threadKind(t) {
    for (const m of (t && Array.isArray(t.msgs) ? t.msgs : [])) {
      if (!m) continue;
      if (m.kind === 'tools' || isBot(m.author) || isAgentCard(m)) return 'bots';
      if (routeWordOf(m.text) || BOT_ROUTE.test(String(m.route || '').trim())) return 'bots';
    }
    return 'note';
  }
  // WHICH SLICE the Comments list is showing: ONE value, D.commentPill, one of
  // COMMENT_PILLS, changed only by setCommentPill (which refuses anything
  // else). 'all' is the default and the state a page opens in until the
  // reader's own choice for that page is read back.
  const COMMENT_PILLS = Object.freeze(['all', 'notes', 'bots']);
  const PILL_LABEL = Object.freeze({ all: 'All', notes: 'Notes', bots: 'With bots' });
  const PILL_OF_KIND = Object.freeze({ note: 'notes', bots: 'bots' });
  const pillOk = p => COMMENT_PILLS.indexOf(p) >= 0;
  // does this thread belong under this pill, by its own content alone
  const pillFits = (pill, t) => pill === 'all' || PILL_OF_KIND[threadKind(t)] === pill;
  // A thread that changes kind WHILE THE READER IS LOOKING at the pill it no
  // longer fits is not whisked away: it is HELD where it is, with a line
  // saying where it now lives, until the reader changes pill, changes page or
  // reloads. Per thread, one of HOLD_STATES ('free' is stored as absence),
  // changed only by moveHold, which refuses a hold under All (nothing can
  // leave All) and a hold on a thread that fits the pill anyway.
  const HOLD_STATES = Object.freeze(['free', 'held']);
  function holdMove(pill, t, to) {
    if (HOLD_STATES.indexOf(to) < 0) return false;
    if (to === 'free') return true;
    return !!t && pillOk(pill) && pill !== 'all' && !pillFits(pill, t);
  }
  // per-author identity, same rule as the review UI: bots get theme colors,
  // humans a deterministic muted hue from their handle
  function authorColor(name) {
    const a = String(name || '').toLowerCase().trim();
    const bot = agentOf(a);
    if (bot) return 'var(--' + bot + ')';
    if (a === 'agent') return 'var(--agent)';
    let h = 5381;
    for (let i = 0; i < a.length; i++) h = ((h << 5) + h + a.charCodeAt(i)) >>> 0;
    return 'oklch(var(--author-l, 0.52) 0.09 ' + (h % 360) + ')';
  }
  function when(ts) {
    const d = new Date(ts);
    if (isNaN(d)) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    return sameDay
      ? d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
      : d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }

  const HINT = '@claude, @codex or @all to bring in the bots · Enter sends, Shift+Enter for a new line';
  // a comment on a passage: a line with only /quote puts the passage there when the thread is published as a blyg post
  // (blyg-note.mjs QUOTE_HINT, the same words; the Hub's reply box shows them too)
  const QUOTE_HINT = 'A line with only /quote puts the quoted passage there.';
  // (blyg-note.mjs TITLE_HINT, the same words)
  const TITLE_HINT = 'A first line “# Title” is the post\'s title.';
  const THREAD_HINT = HINT + '. ' + QUOTE_HINT + ' ' + TITLE_HINT;
  // …except on a project artifact's page chat, which IS a council chat: the
  // council's own rule is that plain text goes to the room, and the companion
  // routes an untagged message there (server.mjs untaggedGoesToAll). The line
  // has to say so, or the reader types a sentence expecting a note and gets
  // two bots. Threads on the same page keep the ordinary rule and the ordinary
  // hint — the difference is real, so it is stated where it applies.
  // Page chat has no Note any more (see THE PILL ROW below): plain text goes
  // to whoever is lit in the row, on every page, artifact or not.
  const COUNCIL_HINT = 'plain text goes to the bot lit above — or tag one · ' + KEY_HINT;
  const CHAT_HINT = COUNCIL_HINT;
  // THE PILL ROW, and the rule it draws.
  //
  // A thread is a conversation with somebody: once the reader has tagged a bot
  // in one, the next message is almost always for the same bot — and having to
  // retype "@claude" every turn (or watch the turn become a note to self when
  // they forget) is the single most-complained-about thing about threads. So a
  // thread remembers its address, the pills SAY what it is, and clicking one
  // changes it without typing.
  //
  // `none` is a first-class pill and not an absence: a note under a passage you
  // have been discussing is a real thing to want, and it is how the reader
  // steps out of a conversation. It is also the default of a thread nobody has
  // ever addressed, which is Discuss's original rule, unmoved.
  //
  // EVERY composer, page chat and the library included (2026-09-04). The row
  // was withheld from page chat on the reasoning that its untagged rule is a
  // different one (server.mjs untaggedGoesToAll) and a second row would
  // contradict it. In use that got it backwards: page chat is the one place
  // where the reader could NOT see who their next sentence would reach — the
  // room on a project artifact, nobody anywhere else — and the answer to two
  // rules is to draw the address, not to hide it. So page chat has the row,
  // lit at All on a confirmed artifact and at Note elsewhere, and it remembers
  // who the reader last wrote to exactly as a thread does.
  //
  // …WITHOUT NOTE (2026-11-06). Page chat is where the reader talks TO the
  // bots; a "note to yourself" there is a message nobody answers, and in use it
  // was exactly that — an untagged page-chat sentence on an ordinary page went
  // to nobody and the reader waited for a reply that was never coming. So page
  // chat (and the library, which is a page chat too) offers Claude · Codex ·
  // All only, starts at All when the reader has never picked, and remembers
  // their last pick after that. A remembered Note — an old message stamped
  // with no route, or a pick from before this change — reads as All. The
  // companion's rule is the same one (server.mjs untaggedGoesToAll / addressOf):
  // an untagged page-chat message goes to whoever the row shows, never nobody.
  // Note stays in margin threads and bubbles, where a note under a passage is
  // a real thing to want.
  const ROUTE_LABEL = { none: 'Note', all: 'All' };
  const routeLabel = h => ROUTE_LABEL[h] || (h.charAt(0).toUpperCase() + h.slice(1));
  const ROUTE_TIP = {
    none: 'a note here — no bot is summoned',
    all: 'both bots answer',
  };
  const routeTip = h => ROUTE_TIP[h] || `@${h} answers — and untagged messages keep going to @${h}`;
  // ⧉ is the same overlap glyph the council's copy button draws as an SVG.
  // A glyph and not a word: the drawer's message controls are a 24px row in
  // the corner of a 420px column, and "copy" would not fit beside ✎ and ✕.
  const COPY_GLYPH = '⧉';
  const COPY_TIP = 'copy this message';
  const COPY_FAIL = 'this browser would not let the drawer copy';
  const COPY_HOLD = 1400;      // how long the button says so
  const PAGE_TARGET = '__page__';
  // The connection's one list of modes, its moves and its words live in
  // config.js (CONN_MODES), shared with the worker and content.js; loaded as a
  // content script ahead of this file, and required in node for the tests.
  const CFG = root.BFPConfig
    || (typeof module !== 'undefined' && typeof require === 'function' ? require('./config.js') : null);
  // where a reader's message asks an agent for a passage (`/tk …`): the same
  // grammar the companion fills and exports by (tkgrammar.js)
  const TKG = root.BFPTkGrammar
    || (typeof module !== 'undefined' && typeof require === 'function' ? require('./tkgrammar.js') : null);
  // "My notes" on a paper or a book (docnotes.js): the tick in a new comment's box and the line in the document's panel
  const DN = root.BFPDocNotes
    || (typeof module !== 'undefined' && typeof require === 'function' ? require('./docnotes.js') : null);
  // The library — one conversation about everything the reader has annotated,
  // as opposed to one page. On the wire it is an ordinary page chat on a page
  // nobody visits (`bfp://library`, the companion's store.mjs owns the
  // definition; this is the same literal, duplicated as normUrl is). In HERE it
  // needs a target of its own, because every map is keyed by target and
  // '__page__' already means the page you are standing on.
  const LIBRARY_URL = 'bfp://library';
  const LIBRARY_TARGET = '__library__';
  const isLibraryUrl = u => String(u || '') === LIBRARY_URL;
  const TAB_KEY = 'bfp:lastTab';
  const WIDTH_KEY = 'bfp:width';
  const EXPORT_KEY = 'bfp:exportMode';
  // how a live answer lands on screen: 'type' (paced, a character at a time)
  // or 'instant' (the chunks exactly as the bridge sends them, which is what
  // this always did). Same one-key idiom as the tab, the width and the export.
  const TYPING_KEY = 'bfp:typing';
  // WHERE A COMMENT IS READ: 'panel' (the drawer, which is what this has
  // always been) or 'bubbles' (a speech bubble beside the highlight, with the
  // drawer left shut). Per browser, same one-key idiom as the typing mode it
  // sits under in the gear panel — and 'panel' is the default, so a reader who
  // never touches the switch sees byte-for-byte what they saw before.
  const BUBBLE_KEY = 'bfp:bubbles';
  // which slice of the archive the pages list is showing — the same
  // one-key-in-extension-storage idiom as the tab, the width and the export
  // mode. A reader who filters to their PDFs is usually still after their PDFs
  // the next time they open the list.
  const FILTER_KEY = 'bfp:pageFilter';
  // which Comments pill (COMMENT_PILLS) each page was last left on — one key,
  // {pageUrl: pill}, only choices other than All, the newest PILL_PAGES_MAX
  const PILL_KEY = 'bfp:commentPill';
  const PILL_PAGES_MAX = 400;
  // The kinds of document a record can be, in the order the chips are drawn.
  // The companion decides a page's kind (its adapter declares it); the drawer
  // only names them.
  //
  // DUPLICATED IN views.mjs (KIND_LABEL and KIND_NAME) across the same
  // extension/server boundary normUrl and tagHue are duplicated across: the two
  // must agree, or the phone and the drawer call the same document different
  // things. tags.test.mjs holds them together.
  const KINDS = [['article', 'Articles'], ['pdf', 'PDFs'], ['gdocs', 'Docs'], ['book', 'Books']];
  const KIND_NAME = { article: 'article', pdf: 'PDF', gdocs: 'Doc', book: 'book' };
  const kindOfRow = p => (KIND_NAME[p && p.kind] ? p.kind : 'article');
  const tagsOfRow = p => (Array.isArray(p && p.tags) ? p.tags : []);
  const TAGS_MAX = 12, TAG_MAX = 40;

  // A tag's color IS its name: FNV-1a over the lowercased name → a hue,
  // 0..359. No picker, no persistence, and the same tag wears the same color
  // on every surface — the saturation and lightness are the theme's
  // (drawer.css --tag-*-l), so the hue is the only thing computed here.
  // Duplicated in views.mjs for the phone (the extension/server boundary,
  // exactly as normUrl is duplicated): the two must agree or one tag is two
  // colors. Case-insensitive because normalizeTags dedupes case-insensitively.
  function tagHue(name) {
    const s = String(name == null ? '' : name).trim().toLowerCase();
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h % 360;
  }
  const W_DEFAULT = 420, W_MIN = 320, W_MAX = 720;

  // The drawer pushes the page aside rather than covering it, so the width has
  // to be clamped against the viewport: never below W_MIN, never more than half
  // the window (and never past W_MAX). On a window narrower than 2×W_MIN the
  // floor wins and we go back to overlapping — better than a 140px drawer.
  function clampWidth(w) {
    const half = (typeof window !== 'undefined' ? window.innerWidth : 1200) / 2;
    const hi = Math.max(W_MIN, Math.min(W_MAX, Math.floor(half)));
    return Math.max(W_MIN, Math.min(Math.round(w) || W_DEFAULT, hi));
  }

  // ── the drawer may never paint without its styles ──────────────────────
  //
  // The drawer's markup goes into a shadow root, and the shadow root used to
  // get its CSS the obvious way: a <link> to drawer.css. A shadow root's
  // <link> DOES NOT BLOCK PAINT the way a document's does — the shadow tree is
  // drawn the moment it is inserted, styled or not — so for as long as that
  // fetch takes, every pane, every popover and every "hidden" card of the
  // drawer is laid out as raw block-level text over the page. On a heavy
  // single-page app (council.botference.com) that window is long enough to
  // see, and it does not close at all when the fetch FAILS: the extension
  // reloaded under the tab and chrome.runtime.getURL now answers nothing, so
  // the href was a relative 'drawer.css' resolved against the site, which
  // answers the app's own index.html with the wrong content type. That is the
  // "unstyled drawer over the sidebar" bug, and it is permanent for that tab.
  //
  // Two rules fix it, and both are here so they can be tested without a DOM:
  //
  //   cssPlan      — where the styling is coming from, decided BEFORE anything
  //                  is put in the shadow root. Text in hand beats a link;
  //                  nothing at all is a refusal to mount, not a relative url.
  //   makeStyleGate — the host is hidden until something confirms the styles
  //                  arrived. A drawer nobody can see is a bug; a drawer
  //                  painted raw over somebody's page is a worse one.
  function cssPlan(opts) {
    const o = opts || {};
    const text = typeof o.cssText === 'string' ? o.cssText.trim() : '';
    if (text) return { mode: 'inline' };
    const url = typeof o.cssUrl === 'string' ? o.cssUrl.trim() : '';
    if (url) return { mode: 'link', href: url };
    return { mode: 'none' };
  }

  // show()/hide() move the host; ask() is the one repair available — go and
  // fetch the stylesheet's TEXT instead (content.js owns that, because only it
  // has a runtime to fetch through). Asked at most once, and never after the
  // styles have already landed.
  function makeStyleGate(show, hide, ask) {
    let ready = false, asked = false;
    try { hide(); } catch (_) { /* no host yet is not a reason to paint */ }
    return {
      get ready() { return ready; },
      get asked() { return asked; },
      ok() {
        if (ready) return false;
        ready = true;
        try { show(); } catch (_) { /* the host went away under us */ }
        return true;
      },
      fail() {
        if (ready || asked) return false;
        asked = true;
        if (ask) { try { ask(); } catch (_) { /* nowhere to ask */ } }
        return true;
      },
    };
  }

  // How long a <link> gets to fire either of its events before the gate goes
  // asking for the text instead. A stylesheet that neither loads nor errors is
  // rare and entirely possible (a worker restart mid-fetch).
  const CSS_WAIT_MS = 2000;

  // ── markdown, for every message ────────────────────────────────────────
  // Bot output is untrusted text; so, for these purposes, is the user's own
  // (another person's, on a shared companion). Every node below is built with
  // createElement and textContent — there is no HTML string anywhere on this
  // path, so markup inside a message can never become markup on the page.
  // Deliberately tiny: fenced code, `- `/`1. ` lists, `- [ ]` checkboxes,
  // #-headings, blank-line paragraphs, [text](http…), bare http(s) urls,
  // **bold**, *italic*, `code`. Anything else stays literal.
  //
  // What is STORED is always the raw text. This is a rendering, and the editor
  // reads the record (findMsg) rather than reading a rendering back.
  const SAFE_URL = /^https?:\/\//i;
  // ---- a file the bots made, linked the way the council web UI links one ----
  //
  // THE REPORT. A bot saved two plots under `work/artifacts/` and wrote
  // `[1. the tail](/files/work/artifacts/thin-tail.svg)`. In the drawer that
  // relative href resolved against the ARTICLE's own origin — a 404 on somebody
  // else's website — and it was a plain link besides, so a reader who clicked
  // it got nothing and a reader who did not never knew there was a plot.
  //
  // `/files/…` is the companion's own route (server.mjs), so it is read here as
  // an address at the COMPANION and never as one on the page. A picture becomes
  // a picture — the bytes arrive as a data: url through the background worker,
  // exactly as a run's figures do, because that is the only path that carries
  // the owner's credentials — and anything else becomes a link at the
  // companion's origin, which is a link that actually opens.
  const FILES_HREF = /^\/files\/(.+)$/;
  const FILE_IMG = /\.(svg|png|jpe?g|gif|webp)$/i;
  const filesRel = href => {
    const m = FILES_HREF.exec(String(href || '').split(/[?#]/)[0]);
    return m ? m[1] : '';
  };
  // Where the companion is. content.js learns it from the background worker —
  // which is the only part of the extension that holds the configuration — and
  // hands it over at create(). Until it does, a /files/ link is left exactly as
  // the bot wrote it, which is what it was before any of this.
  let FILES_BASE = '';
  const filesUrl = rel =>
    FILES_BASE + '/files/' + String(rel).split('/').map(encodeURIComponent).join('/');
  const FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+#.-]*)\s*$/;
  // Any indent, not the usual ≤3: the companion counts a message's checkboxes
  // with the same line-anchored rule, and a nested "    - [ ] …" it counted but
  // this renderer treated as prose would put every later tick on the WRONG box.
  // (Nested lists flatten as a result — the drawer is a 420px column and never
  // drew the second level anyway.)
  const BULLET = /^[ \t]*[-*+]\s+(.*)$/;
  const NUMBER = /^[ \t]*(\d{1,9})[.)]\s+(.*)$/;
  // "- [ ] thing" / "* [x] thing" / "1. [ ] thing" — a real checkbox, not a
  // picture of one. The state lives in the message TEXT (the companion rewrites
  // the brackets), so a refetched thread renders the same ticks with no client
  // state at all.
  const TASK = /^\[([ xX])\]\s+(.*)$/;
  const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
  // one alternation, tried left to right: code spans win over emphasis, so
  // `**not bold**` inside backticks stays literal. The bare url comes LAST and
  // is only ever reached at a position no other rule claimed — the leftmost
  // match wins, so `[text](http…)` and a url inside backticks are both handled
  // by the rule above it and never autolinked twice.
  const INLINE = /(`+)([\s\S]*?)\1|\[([^\]\n]*)\]\(\s*([^()\s]+)\s*\)|\*\*([\s\S]+?)\*\*|\*([^*\n]+)\*|(https?:\/\/[^\s`<>*]+)/;
  // sentence punctuation is not part of the url: "see https://x.example/a." —
  // the full stop belongs to the sentence, and a pasted url in brackets keeps
  // its brackets outside the link
  const URL_TAIL = /[.,;:!?'"\)\]\}]+$/;

  const mk = (tag, cls) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    return e;
  };

  // ── TeX math, for every message ────────────────────────────────────────
  // Math is cut out of the source BEFORE the markdown parser ever sees it.
  // It has to be: `x_1` is a subscript to TeX and an unclosed emphasis to
  // markdown, `\\` is a line break to TeX and nothing to markdown, and a
  // `*` inside \times would come back italicised. So scanMath() finds the
  // spans, protectMath() swaps each one for a placeholder no markdown rule
  // can match, markdown runs on the holed-out text, and substituteMath()
  // puts the RENDERED formula back where the placeholder landed.
  //
  // Delimiters: $…$ and \(…\) inline, $$…$$ and \[…\] display. Rendering is
  // KaTeX (vendored, extension/vendor/katex — no network, ever); with KaTeX
  // absent or the TeX invalid the span degrades to its own source text, so a
  // bad formula costs you a formula and never the message around it.
  //
  // A multi-line $$…$$ collapses to a one-line placeholder, so the drawer and
  // the companion could in principle disagree about a checkbox's ordinal — but
  // only if a line inside the TeX began with "- [ ] ", which is not something
  // valid maths can contain. Not worth padding the placeholder for.
  //
  // The placeholder is NUL-delimited because NUL is the one character that
  // cannot survive a keyboard, a bot, or the companion's JSON — and because
  // no rule in this file (FENCE/BULLET/NUMBER/HEADING/TASK/INLINE) can match
  // it, a placeholder passes through the parser as inert text.
  const MATH_TOKEN = /\u0000(\d+)\u0000/;
  const MATH_TOKEN_G = /\u0000(\d+)\u0000/g;
  // a line that is nothing but one display placeholder — it becomes a block of
  // its own rather than a lump inside a paragraph
  const MATH_BLOCK = /^\s*\u0000(\d+)\u0000\s*$/;

  // how many of `ch` in a row start at i
  function runLen(s, i, ch) {
    let n = 0;
    while (s[i + n] === ch) n++;
    return n;
  }
  // the next run of EXACTLY `want` copies of `ch` at or after `from`
  function findRun(s, from, ch, want) {
    for (let i = s.indexOf(ch, from); i >= 0; i = s.indexOf(ch, i)) {
      const n = runLen(s, i, ch);
      if (n === want) return i;
      i += n;
    }
    return -1;
  }
  // a single $ never reaches past its own paragraph: an opening $ with no
  // partner would otherwise swallow everything down to the next dollar sign
  // three paragraphs later
  function paraEnd(s, from) {
    const m = /\n[ \t]*\n/.exec(s.slice(from));
    return m ? from + m.index : s.length;
  }

  // Where a $…$ actually closes, or -1. Only the FIRST dollar after the opener
  // is ever considered: if that one is not a closer the whole candidate is
  // abandoned, rather than reaching past it for a later dollar. That is what
  // keeps "the $5 fee scales as $n^2$" from typesetting "5 fee scales as $n^2"
  // — the opener at "$5" dies on the space in front of the next dollar, the
  // scanner walks on, and the real formula is found from "$n^2$".
  function closeDollar(s, open, stop) {
    let k = open + 1;
    for (;;) {
      k = s.indexOf('$', k);
      if (k < 0 || k >= stop) return -1;
      if (s[k - 1] !== '\\') break;                // \$ is a literal dollar
      k++;
    }
    if (/\s/.test(s[k - 1])) return -1;            // "…$ 10" — not a closer
    if (/\d/.test(s[k + 1] || '')) return -1;      // "…and$10" — an amount
    return k;
  }

  // Every math span in `src`, in source order: {start, end, tex, display, raw}.
  // Pure — no DOM, no KaTeX — so the node tests can drive it directly.
  function scanMath(src) {
    const s = String(src == null ? '' : src);
    const out = [];
    const add = (start, end, tex, display) => {
      if (!tex.trim()) return false;               // "$$" / "\(\)" is not math
      out.push({ start, end, tex, display, raw: s.slice(start, end) });
      return true;
    };
    let i = 0;
    while (i < s.length) {
      const c = s[i];

      if (c === '`') {
        // a code run — an inline span or a fenced block, both closed by a run
        // of the same length (the rule INLINE already uses). Everything inside
        // is code: `$5` and a fenced block full of \alpha stay literal.
        const run = runLen(s, i, '`');
        const close = findRun(s, i + run, '`', run);
        i = close < 0 ? i + run : close + run;
        continue;
      }

      if (c === '\\') {
        const n = s[i + 1];
        if (n === '(' || n === '[') {
          const shut = n === '(' ? '\\)' : '\\]';
          const end = s.indexOf(shut, i + 2);
          // like $$ above: an empty \(\) is eaten whole, never reopened
          if (end > 0) { add(i, end + 2, s.slice(i + 2, end), n === '['); i = end + 2; continue; }
        }
        i += 2;                                    // \$ \\ \` — never an opener
        continue;
      }

      if (c === '$') {
        if (s[i + 1] === '$') {
          // display math may run over as many lines as it likes; only the
          // single-$ form is paragraph-bound
          const end = s.indexOf('$$', i + 2);
          // an empty pair is consumed whole rather than half: "$$ $$" is two
          // dollar signs and a space, not an opener whose partner is the
          // NEXT "$$" three words later
          if (end > 0) { add(i, end + 2, s.slice(i + 2, end), true); i = end + 2; continue; }
          i += 2;
          continue;
        }
        const prev = i ? s[i - 1] : '';
        const next = s[i + 1] || '';
        // no space after the opening $, nothing word-like before it (kills
        // "US$5"), and a closer inside the same paragraph — or this is a
        // dollar sign and the scanner walks on
        if (!/[A-Za-z0-9]/.test(prev) && next && !/\s/.test(next)) {
          const k = closeDollar(s, i, paraEnd(s, i));
          if (k > 0 && add(i, k + 1, s.slice(i + 1, k), false)) { i = k + 1; continue; }
        }
        i++;
        continue;
      }

      i++;
    }
    return out;
  }

  // src → {text, spans}: the same string with every math span replaced by its
  // placeholder. Also pure.
  function protectMath(src) {
    const s = String(src == null ? '' : src);
    const spans = scanMath(s);
    if (!spans.length) return { text: s, spans };
    const parts = [];
    let at = 0;
    spans.forEach((sp, n) => {
      parts.push(s.slice(at, sp.start), '\u0000' + n + '\u0000');
      at = sp.end;
    });
    parts.push(s.slice(at));
    return { text: parts.join(''), spans };
  }

  // One rendered formula. KaTeX builds real nodes (katex.render, not
  // renderToString), so the no-HTML-string rule of this whole path holds.
  function mathNode(span) {
    const el = mk(span.display ? 'div' : 'span', 'md-math' + (span.display ? '' : ' inline'));
    const K = root.katex;
    try {
      if (!K || !K.render) throw new Error('katex unavailable');
      K.render(span.tex, el, {
        displayMode: span.display,
        throwOnError: true,     // caught right here — see below
        strict: 'ignore',       // no console noise over \over and friends
        trust: false,           // \href / \url never become links
      });
    } catch (e) {
      // Fail soft, always. A formula the bot got half-right, or a KaTeX that
      // did not load, shows the TeX as it was written — the reader loses the
      // typesetting and keeps every word of the message.
      // `raw` is ADDED, never assigned: an inline formula that failed is still
      // inline, and dropping the class would break the sentence onto two lines
      el.classList.add('raw');
      el.textContent = span.raw;
    }
    return el;
  }

  // Put the formulas back. Walks the text nodes markdown produced and splits
  // each one on its placeholders. Inside <code>/<pre> the SOURCE goes back
  // instead of a rendering — scanMath skips code, so this only fires if the
  // two disagree about where a backtick run ended, and code winning is the
  // safe way to disagree.
  function substituteMath(frag, spans) {
    const walk = document.createTreeWalker(frag, NodeFilter.SHOW_TEXT);
    const hits = [];
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      if (MATH_TOKEN.test(n.nodeValue)) hits.push(n);
    }
    for (const node of hits) {
      let code = false;
      for (let p = node.parentNode; p && p !== frag; p = p.parentNode) {
        const t = p.tagName;
        if (t === 'CODE' || t === 'PRE') { code = true; break; }
      }
      const out = document.createDocumentFragment();
      const text = node.nodeValue;
      let at = 0, m;
      MATH_TOKEN_G.lastIndex = 0;
      while ((m = MATH_TOKEN_G.exec(text))) {
        if (m.index > at) out.appendChild(document.createTextNode(text.slice(at, m.index)));
        const span = spans[Number(m[1])];
        if (!span) out.appendChild(document.createTextNode(m[0]));
        else if (code) out.appendChild(document.createTextNode(span.raw));
        else out.appendChild(mathNode(span));
        at = m.index + m[0].length;
      }
      if (at < text.length) out.appendChild(document.createTextNode(text.slice(at)));
      node.parentNode.replaceChild(out, node);
    }
  }

  // ---- word diffs, with formulas and pictures as wholes -------------------
  // Word-level LCS. Both sides are one passage, so the quadratic table is
  // small — and anything unreasonable falls back to the stacked pair the
  // callers draw instead, rather than being diffed at any cost.
  const DIFF_WORDS_MAX = 220;
  // The pictures half lives in anchor.js (imageRefs), beside plainOf, which
  // needs the same answer to keep a picture whole on the page. Asked lazily:
  // anchor.js loads before this file in the page, and a node test that wants
  // pictures puts BFPAnchor on the global first.
  const imageRefsOf = s => {
    const A = root.BFPAnchor;
    return A && A.imageRefs ? A.imageRefs(s) : [];
  };
  // Every span of `s` that must never be cut: each formula (scanMath) and each
  // picture reference, in order, never overlapping — a $…$ inside a figure's
  // caption belongs to the figure.
  function atomsOf(src) {
    const s = String(src == null ? '' : src);
    const pics = imageRefsOf(s).map(r => ({ start: r.start, end: r.end, raw: r.raw, pic: r }));
    const maths = scanMath(s).filter(m => !pics.some(p => m.start < p.end && m.end > p.start))
      .map(m => ({ start: m.start, end: m.end, raw: m.raw, math: m }));
    return pics.concat(maths).sort((a, b) => a.start - b.start);
  }
  // The words of `s`, split on whitespace — except that a formula or a
  // picture is ONE word however many spaces are inside it, so a diff strikes
  // or inserts `$\frac{a}{b}$` whole and never draws half of one struck. The
  // atoms are held as NUL placeholders (no whitespace inside) for the split,
  // then given back their source, so a token is always real text.
  //
  // Whitespace between words is never diffed, and every run is re-joined with
  // a single space. Diffing the gaps as tokens is what makes a word diff
  // render as "beenhad ingone": the space ends up inside one side of the
  // change and the two runs collide.
  function diffTokens(src) {
    const s = String(src == null ? '' : src);
    const atoms = atomsOf(s);
    let text = s;
    if (atoms.length) {
      const parts = [];
      let at = 0;
      atoms.forEach((a, n) => { parts.push(s.slice(at, a.start), '\u0000' + n + '\u0000'); at = a.end; });
      parts.push(s.slice(at));
      text = parts.join('');
    }
    return text.trim().split(/\s+/).filter(Boolean)
      .map(w => w.replace(MATH_TOKEN_G, (_, n) => atoms[+n].raw));
  }
  function wordDiff(a, b) {
    const A = diffTokens(a), B = diffTokens(b);
    if (!A.length || !B.length || A.length > DIFF_WORDS_MAX || B.length > DIFF_WORDS_MAX) return null;
    const n = A.length, m = B.length;
    const L = new Uint16Array((n + 1) * (m + 1));
    const at = (i, j) => i * (m + 1) + j;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        L[at(i, j)] = A[i] === B[j] ? L[at(i + 1, j + 1)] + 1
          : Math.max(L[at(i + 1, j)], L[at(i, j + 1)]);
      }
    }
    const ops = [];           // {t:'=' | '-' | '+', s} — s is a run of words
    const push = (t, w) => {
      const last = ops[ops.length - 1];
      if (last && last.t === t) last.s += ' ' + w; else ops.push({ t, s: w });
    };
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (A[i] === B[j]) { push('=', A[i]); i++; j++; }
      else if (L[at(i + 1, j)] >= L[at(i, j + 1)]) { push('-', A[i]); i++; }
      else { push('+', B[j]); j++; }
    }
    while (i < n) push('-', A[i++]);
    while (j < m) push('+', B[j++]);
    const kept = ops.filter(o => o.t === '=').reduce((s, o) => s + o.s.length, 0);
    // nothing recognisably shared: two different sentences, not an edit —
    // a diff of those is confetti, and the stacked pair is the honest read
    if (kept < Math.min(String(a).trim().length, String(b).trim().length) * 0.2) return null;
    return ops;
  }

  // A suggestion's text as card HTML: escaped, with each formula and each
  // picture left as an inert SLOT carrying its source (and showing it, so a
  // drawer that never hydrates still reads true). fillCardSlots turns the
  // slots into a typeset formula and an <img> after the render, through DOM
  // calls — the no-HTML-string rule of the message path holds here too.
  function richHtml(src) {
    const s = String(src == null ? '' : src);
    const atoms = atomsOf(s);
    if (!atoms.length) return esc(s);
    let out = '', at = 0;
    for (const a of atoms) {
      out += esc(s.slice(at, a.start));
      if (a.math) {
        out += `<span class="sgslot sgmath" data-tex="${esc(a.math.tex)}" data-display="${a.math.display ? 1 : 0}"`
          + ` data-raw="${esc(a.raw)}">${esc(a.raw)}</span>`;
      } else {
        out += `<span class="sgslot sgfig" data-src="${esc(a.pic.src)}" data-alt="${esc(a.pic.alt)}"`
          + ` data-cap="${esc(a.pic.caption || '')}" data-raw="${esc(a.raw)}">${esc(a.raw)}</span>`;
      }
      at = a.end;
    }
    return out + esc(s.slice(at));
  }

  // a link's words may carry emphasis, bold and code (`[*A title*](url)`): drawn as such, and never a link inside a link
  function linkText(a, words) {
    mdInline(words, a);
    for (const inner of [...a.querySelectorAll('a')]) inner.replaceWith(...inner.childNodes);
  }
  function mdInline(text, out) {
    let s = String(text == null ? '' : text);
    for (let guard = 0; guard < 500; guard++) {
      const m = INLINE.exec(s);
      if (!m) break;
      if (m.index) out.appendChild(document.createTextNode(s.slice(0, m.index)));
      if (m[2] !== undefined) {
        const c = mk('code');
        c.textContent = m[2].replace(/^ (.*) $/, '$1');
        out.appendChild(c);
      } else if (m[3] !== undefined) {
        // `![caption](/files/…)` — the `!` is one character of plain text in
        // front of an ordinary link match, so it is read off the source rather
        // than given the INLINE regex a fifth alternative to get wrong.
        const bang = m.index > 0 && s.charAt(m.index - 1) === '!'
          && out.lastChild && out.lastChild.nodeType === 3
          && out.lastChild.data.slice(-1) === '!';
        if (bang) out.lastChild.data = out.lastChild.data.slice(0, -1);
        const rel = filesRel(m[4]);
        if (rel && (bang || FILE_IMG.test(rel))) {
          const fig = mk('figure', 'filefig');
          const img = mk('img', 'filefig-img');
          img.alt = m[3] || rel.split('/').pop();
          img.title = 'Click to enlarge';
          img.setAttribute('data-file', rel);
          fig.appendChild(img);
          if (m[3]) {
            const cap = mk('figcaption');
            cap.textContent = m[3];
            fig.appendChild(cap);
          }
          out.appendChild(fig);
        } else if (rel) {
          // not a picture: a link that opens, at the companion rather than at
          // whatever website the reader happens to be standing on
          const a = mk('a');
          a.setAttribute('href', filesUrl(rel));
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          linkText(a, m[3] || rel);
          out.appendChild(a);
        } else if (SAFE_URL.test(m[4])) {
          const a = mk('a');
          a.setAttribute('href', m[4]);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          linkText(a, m[3] || m[4]);
          out.appendChild(a);
        } else {
          // anything that is not plain http(s) — javascript:, data:, mailto: —
          // is never linkified; the source text is shown as the bot wrote it
          out.appendChild(document.createTextNode(m[0]));
        }
      } else if (m[5] !== undefined) mdInline(m[5], out.appendChild(mk('strong')));
      else if (m[6] !== undefined) mdInline(m[6], out.appendChild(mk('em')));
      else if (m[7] !== undefined) {
        // A url somebody just pasted, which is what a link in a person's own
        // message almost always is. Same rules as a markdown link: http(s)
        // only, opened in a new tab with no window.opener back-reference.
        let url = m[7], tail = '';
        const t = URL_TAIL.exec(url);
        if (t) { tail = t[0]; url = url.slice(0, -tail.length); }
        if (SAFE_URL.test(url) && url.length > 'https://'.length) {
          const a = mk('a');
          a.setAttribute('href', url);
          a.setAttribute('target', '_blank');
          a.setAttribute('rel', 'noopener noreferrer');
          a.textContent = url;
          out.appendChild(a);
        } else out.appendChild(document.createTextNode(url));
        if (tail) out.appendChild(document.createTextNode(tail));
      }
      s = s.slice(m.index + m[0].length);
    }
    if (s) out.appendChild(document.createTextNode(s));
    return out;
  }

  const isBlockStart = l =>
    FENCE.test(l) || BULLET.test(l) || NUMBER.test(l) || HEADING.test(l) ||
    MATH_BLOCK.test(l) || !l.trim();
  // GFM tables, as the council page draws them (assets/app.js): a header row
  // with |, a delimiter row of ---, then body rows until a line without |.
  // A bot comparing two things writes a table; without this it came out as
  // one paragraph of pipes.
  const splitRow = line => {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map(c => c.trim());
  };
  const isDelimRow = line =>
    /^[\s|:-]+$/.test(line) && line.includes('-') && line.includes('|') &&
    splitRow(line).every(c => /^:?-+:?$/.test(c));
  const isTableStart = (lines, i) =>
    lines[i].includes('|') && i + 1 < lines.length && isDelimRow(lines[i + 1]);

  // The tick index a click reports back to the companion: the 0-based ordinal
  // of the checkbox WITHIN ITS MESSAGE, counted in document order. Reset per
  // renderMarkdown() call, which is once per message.
  let taskSeq = 0;
  // …and the same idea for fenced code blocks, which is how a Run button says
  // WHICH block it is about. EVERY fence is counted, python or not: the
  // companion counts the same way (run.mjs codeBlocks), so the ordinal cannot
  // drift between the two over a language tag.
  let codeSeq = 0;

  // `carry` renders a CONTINUATION of the message just rendered: the tick and
  // fence counters keep going instead of restarting at zero. The "▸ more" fold
  // draws one message as two fragments, and both ordinals are ADDRESSES the
  // companion re-derives from the whole stored message (run.mjs codeBlocks,
  // store.mjs's tick walk) — restart them and the second half's Run button
  // runs the first half's code.
  function renderMarkdown(src, carry) {
    const frag = document.createDocumentFragment();
    // math first, always: the parser below must never see a `_`, a `*` or a
    // `\\` that belonged to a formula
    const held = protectMath(String(src == null ? '' : src).replace(/\r\n?/g, '\n'));
    const lines = held.text.split('\n');
    if (!carry) { taskSeq = 0; codeSeq = 0; }
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) { i++; continue; }

      // display math alone on its line is a block, not a lump in a paragraph
      const solo = MATH_BLOCK.exec(line);
      if (solo && held.spans[Number(solo[1])] && held.spans[Number(solo[1])].display) {
        frag.appendChild(mathNode(held.spans[Number(solo[1])]));
        i++;
        continue;
      }

      const fence = FENCE.exec(line);
      if (fence) {
        const close = fence[1][0] === '`' ? /^\s{0,3}```/ : /^\s{0,3}~~~/;
        const buf = [];
        i++;
        while (i < lines.length && !close.test(lines[i])) buf.push(lines[i++]);
        i++;                                     // the closing fence, if there is one
        const pre = mk('pre', 'md-code');
        pre.setAttribute('data-block', String(codeSeq++));
        if (fence[2]) pre.setAttribute('data-lang', fence[2]);
        const code = mk('code');
        code.textContent = buf.join('\n');
        pre.appendChild(code);
        frag.appendChild(pre);
        continue;
      }

      const head = HEADING.exec(line);
      if (head) {
        // rendered as one weight, not six sizes: this is a 420px column, and a
        // bot's "###" should read as a label, not as a billboard
        mdInline(head[2], frag.appendChild(mk('div', 'md-h')));
        i++;
        continue;
      }

      if (isTableStart(lines, i)) {
        const align = splitRow(lines[i + 1]).map(c =>
          /^:-+:$/.test(c) ? 'center' : /^-+:$/.test(c) ? 'right' : '');
        const wrap = mk('div', 'tbl-wrap');
        const table = wrap.appendChild(mk('table'));
        const row = (parent, tag, cells) => {
          const tr = parent.appendChild(mk('tr'));
          cells.forEach((c, k) => {
            const cell = tr.appendChild(mk(tag));
            if (align[k]) cell.setAttribute('style', 'text-align:' + align[k]);
            mdInline(c, cell);
          });
        };
        row(table.appendChild(mk('thead')), 'th', splitRow(line));
        const tbody = table.appendChild(mk('tbody'));
        let j = i + 2;
        while (j < lines.length && lines[j].includes('|') && lines[j].trim()) {
          row(tbody, 'td', splitRow(lines[j])); j++;
        }
        frag.appendChild(wrap);
        i = j;
        continue;
      }

      if (BULLET.test(line) || NUMBER.test(line)) {
        const ordered = !BULLET.test(line);
        const list = mk(ordered ? 'ol' : 'ul', 'md-list');
        if (ordered) {
          const n = Number(NUMBER.exec(line)[1]);
          if (n > 1) list.setAttribute('start', String(n));
        }
        let tasks = 0;
        while (i < lines.length) {
          const m = (ordered ? NUMBER : BULLET).exec(lines[i]);
          if (!m) break;
          i++;
          let txt = ordered ? m[2] : m[1];
          // lazy continuation: a wrapped item keeps flowing into the same <li>
          while (i < lines.length && !isBlockStart(lines[i]) && !isTableStart(lines, i)) txt += ' ' + lines[i++].trim();
          const task = TASK.exec(txt);
          const li = list.appendChild(mk('li'));
          if (!task) { mdInline(txt, li); continue; }
          tasks++;
          const done = task[1] !== ' ';
          li.className = 'md-task' + (done ? ' done' : '');
          const box = mk('input', 'md-tick');
          box.type = 'checkbox';
          box.checked = done;
          box.setAttribute('data-tick', String(taskSeq++));
          box.setAttribute('aria-label', task[2]);
          li.appendChild(box);
          mdInline(task[2], li.appendChild(mk('span', 'md-tasktext')));
        }
        // a list of checkboxes carries its own markers; the bullets would be
        // a second, quieter bullet in front of every one of them
        if (tasks) list.classList.add('md-tasklist');
        frag.appendChild(list);
        continue;
      }

      const buf = [];
      while (i < lines.length && !isBlockStart(lines[i]) && !isTableStart(lines, i)) buf.push(lines[i++]);
      mdInline(buf.join('\n'), frag.appendChild(mk('p', 'md-p')));
    }
    if (held.spans.length) substituteMath(frag, held.spans);
    return frag;
  }

  // ── the room protocol's JSON footer ────────────────────────────────────
  // Free-form mode tells each bot to end its turn with a JSON footer
  // {"status","next","writer","summary"} (core/room_prompts.py). The
  // controller strips a well-formed TRAILING one before the companion ever
  // sees it, but a bot that pretty-prints it, drops it mid-message, or is
  // still half-way through writing it leaks raw braces into the prose — and
  // here the prose is PERSISTED, so a leak is permanent. So lift every
  // envelope out wherever it sits and render it as a subdued chip.
  //
  // One deliberate exception: an envelope inside a fenced code block is left
  // exactly where it is. The drawer numbers fenced blocks for the Run button
  // and the companion re-parses the STORED text with the same counter
  // (run.mjs codeBlocks), so removing a fence — or hollowing one out — would
  // point every later Run button at the wrong block.
  const ENV_KEYS = new Set(['status', 'next', 'writer', 'summary']);
  const isEnvelope = v =>
    v && typeof v === 'object' && !Array.isArray(v) &&
    typeof v.status === 'string' &&
    ('next' in v || 'summary' in v) &&
    Object.keys(v).every(k => ENV_KEYS.has(k));
  // a half-written envelope at the very end of a live stream: `{"status": "co`
  // with no closing brace yet
  const PARTIAL_ENV = /[ \t]*\{[ \t\r\n]*"(?:status|next|writer|summary)"[ \t]*:[^{}]*$/;
  // how far past a '{' the "status" key may sit before we stop believing this
  // is an envelope — also what keeps a message full of JSON from costing a
  // balanced-brace scan per opening brace on every streamed delta
  const ENV_LOOKAHEAD = 600;

  // [start, end) of every fenced code block, so nothing above reaches inside
  // one. An unclosed fence (mid-stream) runs to the end of the text.
  function fencedRanges(s) {
    const out = [];
    let at = 0, open = null;
    for (const line of s.split('\n')) {
      const f = FENCE.exec(line);
      if (!open) { if (f) open = { start: at, ch: f[1][0] }; }
      else if (new RegExp('^\\s{0,3}' + (open.ch === '`' ? '```' : '~~~')).test(line)) {
        out.push([open.start, at + line.length]);
        open = null;
      }
      at += line.length + 1;
    }
    if (open) out.push([open.start, s.length]);
    return out;
  }

  // brace-balanced read of the JSON object starting at s[at] ('{'), honouring
  // strings and escapes so a "}" inside a summary cannot end it early
  function readObject(s, at) {
    let depth = 0, inStr = false, esc = false;
    for (let i = at; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') {
        depth--;
        if (depth === 0) {
          try { return { value: JSON.parse(s.slice(at, i + 1)), end: i + 1 }; }
          catch { return null; }
        }
      }
    }
    return null;              // unterminated (mid-stream, or not JSON at all)
  }

  // text -> {text, envs}: the prose with every bare envelope lifted out, in
  // the order they appeared.
  function splitEnvelopes(raw) {
    const s = String(raw == null ? '' : raw);
    const envs = [];
    if (s.indexOf('"status"') === -1) return { text: s, envs };
    const fences = fencedRanges(s);
    const inFence = i => fences.some(([a, b]) => i >= a && i < b);
    let out = '', i = 0;
    for (;;) {
      const j = s.indexOf('{', i);
      if (j < 0) { out += s.slice(i); break; }
      if (inFence(j) || !/"status"[ \t]*:/.test(s.slice(j, j + ENV_LOOKAHEAD))) {
        out += s.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      const got = readObject(s, j);
      if (got && isEnvelope(got.value)) {
        out += s.slice(i, j);
        envs.push(got.value);
        i = got.end;
        continue;
      }
      out += s.slice(i, j + 1);
      i = j + 1;
    }
    // …and the one that is still being typed, if the tail is not inside a fence
    if (!inFence(s.length - 1)) {
      const cut = out.replace(PARTIAL_ENV, '');
      if (cut !== out) { out = cut; envs.push(null); }
    }
    // an envelope on its own line leaves the line behind it: close the gap so
    // the prose does not grow a hole where the JSON used to be. Only when
    // something was actually taken — a message with no footer keeps its own
    // blank lines exactly as written, fenced code included.
    if (envs.length) out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n');
    return { text: envs.length ? out.trim() : out, envs: envs.filter(Boolean) };
  }

  // ── "▸ more": the long half of a capped answer ──────────────────────────
  // A bot leads with the short answer and puts the rest after one marker line,
  // `<!--more-->` (bridge-system-prompt rule 1). The drawer shows the head and
  // folds the tail behind a disclosure exactly like the tools row above.
  // A marker inside a fenced block is code, not a marker — the same rule
  // splitEnvelopes obeys, and for the same reason.
  //
  // This parser is duplicated, byte for byte, in ../more.mjs (the companion,
  // for the Obsidian export) and in reader.js (the phone) — the extension can
  // import from neither. test/more.test.mjs pins the three copies together.

  // A long reply with NO marker folds too. Rule 1 asks the bots to place the
  // marker themselves, and Claude does; Codex mostly does not, so its long
  // answers arrived whole while Claude's arrived folded, and the reader asked
  // why one bot had a "more" and the other had not. The fallback keeps the
  // first paragraph (or the first ~500 characters, whichever comes first after
  // 200) as the head and folds the rest. A reply with its own marker is left
  // exactly as the bot cut it — the bot's judgement beats the rule of thumb.
  var AUTOFOLD_MIN = 900;      // characters; shorter replies never fold
  var AUTOFOLD_HEAD_MIN = 200; // the head keeps at least this much…
  var AUTOFOLD_HEAD_MAX = 500; // …and cuts at the first blank line before this
  function autoFold(cut) {
    if (!cut || cut.more || String(cut.head || '').length < AUTOFOLD_MIN) return cut;
    var s = cut.head, fence = false, at = -1, pos = 0;
    var lines = s.split('\n');
    for (var i = 0; i < lines.length; i++) {
      var f = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(lines[i]);
      if (f) fence = !fence;
      pos += lines[i].length + 1;
      if (!fence && lines[i].trim() === '' && pos >= AUTOFOLD_HEAD_MIN) { at = i; break; }
      if (pos > AUTOFOLD_HEAD_MAX && at < 0 && !fence && lines[i].trim() === '') { at = i; break; }
    }
    if (at < 0) return cut;                 // one long paragraph or a fence: leave it
    var head = lines.slice(0, at).join('\n').replace(/\s+$/, '');
    var more = lines.slice(at + 1).join('\n').replace(/^\s+/, '');
    if (!more.trim() || head.length < AUTOFOLD_HEAD_MIN) return cut;
    return { head: head, more: more, auto: true };
  }

  // ⟦more⟧ begin — byte-identical in extension/drawer.js and reader.js
  var MORE_MARK = /^[ \t]*<!--[ \t]*more[ \t]*-->[ \t]*$/i;
  function splitMore(raw) {
    var s = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
    if (s.indexOf('<!--') === -1) return { head: s, more: '' };
    var lines = s.split('\n');
    var fence = '', at = -1, tail = [];
    for (var i = 0; i < lines.length; i++) {
      var f = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(lines[i]);
      if (f) {
        if (!fence) fence = f[1];
        else if (f[1].charAt(0) === fence.charAt(0) && f[1].length >= fence.length) fence = '';
      } else if (!fence && MORE_MARK.test(lines[i])) {
        if (at < 0) at = i;
        continue;
      }
      if (at >= 0) tail.push(lines[i]);
    }
    if (at < 0) return { head: s, more: '' };
    var head = lines.slice(0, at).join('\n').replace(/\s+$/, '');
    var more = tail.join('\n').replace(/^\s+/, '').replace(/\s+$/, '');
    if (!head) return { head: more, more: '' };
    return { head: head, more: more };
  }
  function stripMore(raw) {
    var p = splitMore(raw);
    return p.more ? p.head + '\n\n' + p.more : p.head;
  }
  // ⟦more⟧ end

  // WHERE A PASSAGE IS, on a document with no page numbers.
  //
  // A PDF card can say "p. 12"; an ordinary web page could say nothing at all,
  // so two cards quoting the same sentence from two places in a long article
  // were indistinguishable in the panel — and where the words around them were
  // identical too, the second thread simply orphaned. A thread made on a web
  // page now remembers the heading it sat under and which copy of the words it
  // was, and this is how that reads. Byte-identical in ../store.mjs (which
  // sanitizes it on the way in) and reader.js; pinned by test/where.test.mjs.

  // ⟦where⟧ begin — byte-identical in extension/drawer.js and reader.js
  var WHERE_SMALL = ['', '1st', '2nd', '3rd'];
  function nthWord(n) {
    n = Number(n) || 0;
    if (n < 1) return '';
    if (n < 4) return WHERE_SMALL[n];
    var teen = n % 100, unit = n % 10;
    return n + (teen > 10 && teen < 14 ? 'th'
      : unit === 1 ? 'st' : unit === 2 ? 'nd' : unit === 3 ? 'rd' : 'th');
  }
  function whereParts(t) {
    var out = [];
    var sec = String((t && t.section) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (sec) out.push('\u00a7 ' + sec);
    var occ = Number(t && t.occurrences) || 0;
    var ord = Number(t && t.ordinal) || 0;
    if (occ > 1 && ord > 0 && ord <= occ) out.push(nthWord(ord) + ' of ' + occ);
    return out;
  }
  // ⟦where⟧ end

  // The one line, whichever kind of document it came off: a paged one says the
  // page, an unpaged one says the heading and — only where the words repeat —
  // which copy this is. Nothing to say is nothing drawn, which is what every
  // card that existed before this shows.
  const whereText = t => (Number(t && t.page) > 0
    ? 'p. ' + Number(t.page)
    : whereParts(t).join(' \u00b7 '));

  // The renderers below build HTML strings; markdown must not. Each bot reply
  // parks its text in this slot map and gets an empty <div data-md="…">, which
  // render() fills from the DOM side once the string has landed.
  let mdSeq = 0;
  const mdSlots = new Map();
  function mdSlot(text) {
    const id = 'md' + (++mdSeq);
    mdSlots.set(id, text);
    return id;
  }
  // The footer as one quiet line: a status dot, the status word, whatever the
  // bot summarised, and who it handed the floor to. DOM nodes and textContent
  // only, like everything else on the message path.
  const ENV_NEXT = { '@user': 'back to you', '@claude': 'over to @claude', '@codex': 'over to @codex' };
  function envRow(envs) {
    const row = mk('div', 'envrow');
    for (const env of envs) {
      const chip = row.appendChild(mk('div', 'env env-' + String(env.status).replace(/\W+/g, '')));
      chip.appendChild(mk('span', 'env-dot')).setAttribute('aria-hidden', 'true');
      chip.appendChild(mk('span', 'env-status')).textContent = String(env.status || '');
      if (env.summary) chip.appendChild(mk('span', 'env-sum')).textContent = String(env.summary);
      const next = String(env.next || '').toLowerCase();
      if (next) {
        chip.appendChild(mk('span', 'env-next')).textContent =
          ENV_NEXT[next] || ('over to ' + next);
      }
      if (env.writer) chip.appendChild(mk('span', 'env-writer')).textContent = 'writer ' + env.writer;
      chip.setAttribute('title', 'room protocol footer — ' + JSON.stringify(env));
    }
    return row;
  }
  function fillMarkdown(scope) {
    scope.querySelectorAll('.ctext[data-md]').forEach(el => {
      const text = mdSlots.get(el.getAttribute('data-md'));
      if (text == null) return;
      const split = splitEnvelopes(text);
      el.textContent = '';
      el.appendChild(renderMarkdown(split.text, el.hasAttribute('data-md-cont')));
      // what the copy button hands back: what was WRITTEN, not what was drawn
      el.setAttribute('data-raw', split.text);
      if (split.envs.length) el.insertAdjacentElement('afterend', envRow(split.envs));
    });
    mdSlots.clear();
  }

  // ── is a bot working? one chat's turn, as one value ─────────────────────
  // Every chat — the page chat, the library chat, each comment thread — has
  // ONE value in D.turns saying where its bot turn stands. Its modes:
  //   'idle'     — no turn (the value may also be null): nothing to wait for.
  //   'waiting'  — the companion has taken a message and the turn has not
  //                started yet (the agents are waking, another chat has the
  //                floor). `text` says why, in plain words.
  //   'working'  — a bot is answering. The working chip and its stop button
  //                show, and STAY, until the turn really ends — however long
  //                a tool run keeps it quiet.
  //   'stopping' — the reader pressed stop; the turn has not ended yet.
  //   'lost'     — a turn was under way and the companion cannot be reached,
  //                so nobody here can say whether it still is.
  // The truth comes from the companion: its turn-start / turn-end events, and
  // its own record of what is running (GET /page `turns`, see setTurns), which
  // is what a reload, a second tab or a lost event comes back to. Never from
  // how long it has been quiet.
  const TURN_MODES = ['idle', 'waiting', 'working', 'stopping', 'lost'];
  const turnMode = t => (t && TURN_MODES.indexOf(t.mode) > 0 ? t.mode : 'idle');
  // what a 'lost' chat says, where its working chip was
  const TURN_LOST_TEXT = 'can’t reach the companion — the bot may still be working';
  // …and every way it changes, with the modes each move may start from
  // (turnMove refuses the rest):
  //   wait   — idle|waiting|lost → waiting (arg {text})
  //   start  — any → working (arg {agents}): a turn began, or the companion
  //            says one is running; from working it is the next turn
  //   hear   — working|stopping → the same mode, with who is speaking or what
  //            video is being watched (arg {speaker} | {watching})
  //   stop   — working → stopping
  //   unstop — stopping → working: the stop did not go through
  //   lose   — waiting|working|stopping → lost
  //   end    — any → idle: finished, failed, dropped, or the chat was put
  //            away. Never refused.
  const TURN_MOVES = Object.freeze({
    wait: ['idle', 'waiting', 'lost'], start: TURN_MODES, hear: ['working', 'stopping'],
    stop: ['working'], unstop: ['stopping'], lose: ['waiting', 'working', 'stopping'], end: TURN_MODES,
  });
  const canTurnMove = (t, move) => !!TURN_MOVES[move] && TURN_MOVES[move].indexOf(turnMode(t)) !== -1;
  // The one way the value changes. Pure: (value, move, arg, at) → value. `at`
  // is a stamp the caller hands in on every boundary (anything but `hear`), so
  // "has this chat moved since I last looked?" is one comparison. An unknown
  // move, or a move from a mode it does not start from, throws.
  function turnMove(t, move, arg, at) {
    if (!TURN_MOVES[move]) throw new Error('turn: no such move ' + move);
    const mode = turnMode(t);
    if (!canTurnMove(t, move)) throw new Error('turn: cannot ' + move + ' while ' + mode);
    const a = arg || {};
    const stamp = at == null ? ((t && t.at) || 0) : at;
    if (move === 'end') return { mode: 'idle', at: stamp };
    if (move === 'lose') return { mode: 'lost', at: stamp };
    if (move === 'wait') {
      const text = String(a.text || (mode === 'waiting' && t.text) || 'waiting to start…');
      return { mode: 'waiting', at: stamp, text };
    }
    if (move === 'start') {
      return { mode: 'working', at: stamp, speaker: '', watching: '', live: [],
               agents: Array.isArray(a.agents) ? a.agents.filter(Boolean).map(String) : [] };
    }
    if (move === 'stop') return { ...t, mode: 'stopping', at: stamp };
    if (move === 'unstop') return { ...t, mode: 'working', at: stamp };
    // hear
    const next = { ...t, live: (t.live || []).slice() };
    if (a.speaker) {
      next.speaker = String(a.speaker);
      if (next.live.indexOf(next.speaker) === -1) next.live.push(next.speaker);
    }
    if (a.watching !== undefined) next.watching = String(a.watching || '');
    return next;
  }
  // What the companion's record says about one page (GET /page `turns`:
  // [{target, state: 'running'|'waiting', agents}]), as the moves that bring
  // the chats in `scope` level with it. Pure: (turns now, record, scope test,
  // `asked` = the stamp when the record was asked for) → [[target, move, arg]].
  // A chat that has moved since the question was asked is left alone: what it
  // knows is newer than the answer.
  function turnPlan(turns, record, inScope, asked) {
    const want = {};
    for (const r of record || []) {
      if (!r || !r.target) continue;
      // a page's lane is serial: if any of a chat's turns is running, it is
      // working, whatever is queued behind it
      if (r.state === 'running' || !want[r.target]) want[r.target] = r;
    }
    const moves = [];
    const targets = Object.keys(turns || {}).concat(Object.keys(want))
      .filter((k, i, all) => all.indexOf(k) === i && inScope(k));
    for (const k of targets) {
      const t = (turns || {})[k] || null;
      if (t && (t.at || 0) > asked) continue;
      const mode = turnMode(t), r = want[k];
      if (!r) { if (mode !== 'idle') moves.push([k, 'end']); continue; }
      if (r.state === 'running') {
        if (mode !== 'working' && mode !== 'stopping') moves.push([k, 'start', { agents: r.agents }]);
        continue;
      }
      // waiting on the companion's side: a chat we thought was working has
      // finished that turn, and the next one has not begun
      if (mode === 'working' || mode === 'stopping') moves.push([k, 'end']);
      if (mode !== 'waiting') moves.push([k, 'wait', {}]);
    }
    return moves;
  }

  // ── a long conversation: a window on its newest messages ────────────────
  // Every message list the panel draws — the page chat, the library chat and
  // every comment thread — is read the way a messaging app is read: it opens
  // on its newest stretch, and older messages appear above it when the reader
  // asks ("Show earlier messages", or, in a chat, scrolling up to it). No
  // middle ever folds away, so nothing the reader has not read can hide, and
  // a new reply never hides anything already on screen. (Until 2026-11-11 a
  // comment thread folded its middle instead; that fold is gone.)
  //
  // The window is counted in MESSAGES (tool rows are not messages) but cut in
  // whole UNITS — what the drawer draws: a person's message is one unit, and a
  // bot's whole turn (its merged tool row plus every answer in it) is another
  // — so a turn's "Explored · 4 steps" row never survives on its own above an
  // answer that is not drawn.

  // The raw msgs list grouped exactly the way msgsHtml draws it.
  // Reddit-style nesting, decided ONCE for a list. A message with `parent_ts`
  // (a summoned agent's card) leaves the top-level flow and is filed under its
  // parent: the message with that ts — the summoner's own, when two share a
  // millisecond. `top` is what the units are built from; `kids` is what each
  // parent draws under itself. Grouped by parent, not by arrival, so a card
  // stays under its message however many replies land after it. A card whose
  // parent is not in the list (deleted, or a record from another companion)
  // stays in the flow rather than vanishing.
  function nestMsgs(list) {
    const msgs = (list || []).filter(Boolean);
    const kids = new Map();
    const top = [];
    for (const m of msgs) {
      if (!m.parent_ts || !isAgentCard(m)) { top.push(m); continue; }
      const by = String((m.agent && m.agent.summoned_by) || '').toLowerCase();
      const cands = msgs.filter(p => p !== m && p.ts === m.parent_ts && !isAgentCard(p) && p.kind !== 'tools');
      const parent = cands.find(p => by && String(p.author || '').toLowerCase().startsWith(by)) || cands[0];
      if (!parent) { top.push(m); continue; }
      if (!kids.has(parent)) kids.set(parent, []);
      kids.get(parent).push(m);
    }
    return { top, kids };
  }
  // What an agent card's status line says: the agent's state and how long it
  // took, from the controller's own `elapsed_s` — never from clocks here.
  function agentStatus(a) {
    const s = String((a && a.status) || 'working');
    const started = Number(a && a.started_at) || 0;
    if (s === 'working' && started > 0) {
      const t = Math.max(0, Math.floor(Date.now() / 1000 - started));
      return 'working… ⏱ ' + Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
    }
    const secs = Math.max(0, Math.floor(Number((a && a.elapsed_s)) || 0));
    const mmss = Math.floor(secs / 60) + ':' + String(secs % 60).padStart(2, '0');
    return s === 'working' ? 'working…'
      : s === 'done' ? 'done in ' + mmss
        : s === 'failed' ? 'failed after ' + mmss
          : s === 'timeout' ? 'timed out after ' + mmss : s;
  }
  // a bot's turn, for grouping: the bot's words, its tool rows, and any agent
  // card that could not be nested
  const botish = m => m.kind === 'tools' || isBot(m.author) || isAgentCard(m);
  function msgUnits(list) {
    const msgs = nestMsgs(list).top;
    const units = [];
    for (let i = 0; i < msgs.length; i++) {
      if (!botish(msgs[i])) { units.push([msgs[i]]); continue; }
      const span = [];
      while (i < msgs.length && botish(msgs[i])) span.push(msgs[i++]);
      i--;
      units.push(span);
    }
    return units;
  }

  const MSG_WINDOW = 20;  // about this many messages when a conversation opens
  const MSG_STEP = 20;    // …and about this many more per reveal
  const unitMsgCount = u => (u || []).filter(m => m && m.kind !== 'tools').length;
  const unitKey = u => (u && u[0] ? String(u[0].ts) + '|' + String(u[0].author || '') : '');

  // The window's ONE value, per target (a chat or a thread). It has two
  // modes, named here:
  //   'newest' — the value is null: nothing pinned yet; the window is the
  //              default newest stretch. A conversation is in this mode when
  //              it has just been opened (or reset), until its first draw
  //              pins it.
  //   'from'   — the value is { key, at }: the window starts at the unit whose
  //              first message is `key` ("ts|author"); `at` is that unit's
  //              index when it was set, used only if the key has gone (the
  //              message was deleted, or this is a different conversation now).
  // ANCHORED, not a count from the end: a message arriving at the bottom
  // never moves the top, and nothing revealed is ever hidden again by one.
  const MSG_WINDOW_MODES = ['newest', 'from'];
  const msgWindowMode = win => (win && win.key != null ? 'from' : 'newest');
  // …and every way it changes, in one list (msgWindowMove refuses the rest):
  //   pin    — newest → from, at the default stretch (the first draw does it)
  //   reveal — about MSG_STEP more messages above the current top
  //   widen  — far enough up to include the message `test` picks out
  //   reset  — back to newest (a different page or chat, the panel reopened)
  const MSG_WINDOW_MOVES = ['pin', 'reveal', 'widen', 'reset'];

  // where the default newest stretch starts: whole units from the end until
  // they hold `want` messages (or the conversation runs out)
  function stretchStart(units, end, want) {
    let i = end, c = 0;
    while (i > 0 && c < want) { i--; c += unitMsgCount(units[i]); }
    return i;
  }
  // What a conversation draws: units [start, n), and `hidden` messages above
  // them. Never less than the default newest stretch, whatever the value
  // says — a stale anchor (a deleted message, a different conversation) can
  // only widen it.
  function msgWindowPlan(units, win) {
    const n = (units || []).length;
    const dflt = stretchStart(units || [], n, MSG_WINDOW);
    let start = dflt;
    if (msgWindowMode(win) === 'from') {
      let at = -1;
      for (let i = 0; i < n; i++) if (unitKey(units[i]) === win.key) { at = i; break; }
      if (at < 0) at = Math.max(0, Math.min(n, Number(win.at) || 0));
      start = Math.min(at, dflt);
    }
    let hidden = 0;
    for (let i = 0; i < start; i++) hidden += unitMsgCount(units[i]);
    return { start, hidden, mode: msgWindowMode(win) };
  }
  const winAt = (units, i) => ({ key: unitKey(units[i]), at: i });
  // The one way the value changes. Pure: (units, value, move, test) → value.
  // An unknown move, or pinning a window that is already pinned, throws.
  function msgWindowMove(units, win, move, test) {
    if (MSG_WINDOW_MOVES.indexOf(move) === -1) throw new Error('message window: no such move ' + move);
    const mode = msgWindowMode(win);
    if (move === 'reset') return null;
    if (move === 'pin' && mode !== 'newest') throw new Error('message window: already pinned');
    const n = (units || []).length;
    if (!n) return win || null;          // nothing to anchor to yet
    const { start } = msgWindowPlan(units, win);
    if (move === 'pin') return winAt(units, start);
    if (move === 'reveal') {
      if (start === 0) return mode === 'newest' ? winAt(units, 0) : win;
      return winAt(units, stretchStart(units, start, MSG_STEP));
    }
    // widen: the unit holding the message `test` picks out
    let at = -1;
    for (let i = 0; i < n && at < 0; i++) if (typeof test === 'function' && units[i].some(m => test(m))) at = i;
    if (at < 0 || at >= start) return mode === 'newest' ? winAt(units, start) : win;
    return winAt(units, at);
  }

  // ── editing one of your own messages ─────────────────────────────────────
  // ✎ on a message puts an edit box where its words were. Which message is
  // being edited is ONE value, D.edit, never the DOM: a redraw (a bot's reply
  // landing, a poll) rebuilds the panel, and the box has to come back with
  // what was typed in it. Two modes, named here:
  //   'none' — the value is null: no message is being edited.
  //   'open' — the value is { target, ts, author, text, start, end }: the
  //            message (its conversation, its ts, its author — a ts alone is
  //            not an identity, see findMsg) and the draft so far, with the
  //            caret/selection inside it.
  // One edit at a time, in the panel or in a bubble, wherever the message is
  // drawn: the editor is drawn by whatever draws that message.
  const EDIT_MODES = ['none', 'open'];
  const editMode = ed => (ed && ed.target != null ? 'open' : 'none');
  // …and every way it changes, in one list (editMove refuses the rest):
  //   start  — none → open, on one message, its stored text as the draft
  //   type   — open → open, the draft (and caret) as the reader left it
  //   save   — open → none, once the companion has taken the new text
  //   cancel — open → none, the message left as it was
  //   leave  — anything → none: the reader left the chat or the page, or the
  //            message is gone; never refused, since there may be no edit
  const EDIT_MOVES = ['start', 'type', 'save', 'cancel', 'leave'];
  // The one way the value changes. Pure: (value, move, arg) → value. An
  // unknown move, a second start while one edit is open, and typing, saving
  // or cancelling with none open all throw.
  function editMove(ed, move, arg) {
    if (EDIT_MOVES.indexOf(move) === -1) throw new Error('edit: no such move ' + move);
    const mode = editMode(ed);
    if (move === 'leave') return null;
    if (move === 'start') {
      if (mode === 'open') throw new Error('edit: one message is already being edited');
      const a = arg || {};
      if (a.target == null || a.target === '' || a.ts == null || a.ts === '') throw new Error('edit: start needs a message');
      const text = String(a.text == null ? '' : a.text);
      return { target: String(a.target), ts: String(a.ts), author: String(a.author == null ? '' : a.author),
               text, start: text.length, end: text.length };
    }
    if (mode !== 'open') throw new Error('edit: no message is being edited');
    if (move === 'type') {
      const a = arg || {};
      const text = a.text == null ? ed.text : String(a.text);
      const clamp = (v, d) => { const n = Number(v); return Number.isFinite(n) ? Math.max(0, Math.min(text.length, n)) : d; };
      const start = clamp(a.start, Math.min(ed.start, text.length));
      const end = Math.max(start, clamp(a.end, Math.min(ed.end, text.length)));
      return { ...ed, text, start, end };
    }
    return null;   // save, cancel
  }
  // whether `r`, drawn in conversation `target`, is the message being edited
  const isEditOf = (ed, target, r) => editMode(ed) === 'open' && !!r
    && ed.target === String(target) && ed.ts === String(r.ts) && ed.author === String(r.author == null ? '' : r.author);

  // ── "+ new chat" and its archive chooser ─────────────────────────────────
  // What the "+ new chat" control is doing is ONE value, D.newchat.mode, never
  // a pile of flags. Its modes, named here:
  //   'idle'     — the two buttons, nothing more
  //   'confirm'  — the one-step "start a fresh chat here?" ask is up
  //   'reading'  — the archive chooser is open, its rows being read
  //   'list'     — the archive chooser is open, its rows on screen
  //   'starting' — a fresh chat is being started (after yes)
  //   'opening'  — a set-aside chat is being opened (`index` says which)
  // The rest of the value is data, not a mode: `list` (the rows once read, or
  // null), `err` (the last thing that went wrong, or '').
  // THE POP-OVERS over the drawer: the /help list, the model picker, the
  // export chooser and the project picker. At most ONE is open — opening one
  // closes whichever was — so which one is a single named value (POPOVERS),
  // kept in D.popover and changed only by setPopover. (It was four yes/no
  // flags, and two of them could be up at once.)
  const POPOVERS = Object.freeze(['none', 'help', 'models', 'export', 'projects', 'reader']);
  // A BUTTON THAT DOES ONE THING AND SAYS HOW IT WENT — send review, make
  // artifact, publish (which ask first) and continue in council (which does
  // not). Each keeps ONE value, `mode`, one of ACT_MODES, changed only by
  // actMove; `err` is what a failure said and `note` what a success said, and
  // each is written only by the move into its own mode. (They were a
  // `confirm` and a `busy` flag beside err/note, and nothing stopped a button
  // being "asking" and "working" at once.)
  //   ask     — idle | done | failed → confirm   (the button pressed)
  //   decline — confirm → idle                   ("no")
  //   start   — confirm → busy                   ("yes")
  //   go      — idle | done | failed → busy      (a button that does not ask)
  //   done    — busy → done, `arg` = what to say (may be '')
  //   failed  — busy → failed, `arg` = why
  const ACT_MODES = Object.freeze(['idle', 'confirm', 'busy', 'done', 'failed']);
  const ACT_MOVES = Object.freeze({
    ask: ['idle', 'done', 'failed'], decline: ['confirm'], start: ['confirm'],
    go: ['idle', 'done', 'failed'], done: ['busy'], failed: ['busy'],
  });
  const ACT_TO = { ask: 'confirm', decline: 'idle', start: 'busy', go: 'busy', done: 'done', failed: 'failed' };
  const actMode = a => (a && ACT_MODES.indexOf(a.mode) !== -1 ? a.mode : 'idle');
  const canActMove = (a, move) => !!ACT_MOVES[move] && ACT_MOVES[move].indexOf(actMode(a)) !== -1;
  // The one way it changes. Changes the button's value in place (it also
  // carries what the confirm row was typed into), and throws on an unknown
  // move or one from the wrong mode — callers that might race ask canActMove.
  function actMove(a, move, arg) {
    if (!ACT_MOVES[move]) throw new Error('button: no such move ' + move);
    if (!canActMove(a, move)) throw new Error('button: cannot ' + move + ' while ' + actMode(a));
    a.mode = ACT_TO[move];
    a.err = move === 'failed' ? String(arg || '') : '';
    a.note = move === 'done' ? String(arg || '') : '';
    return a;
  }
  const actIdle = extra => ({ mode: 'idle', err: '', note: '', ...(extra || {}) });
  // A LIST READ FROM THE COMPANION — your pages, the Library conversation,
  // the project roster, a project's past chats, the model list, the memory
  // cards. Each keeps ONE value, `load`, one of LOAD_MODES, changed only by
  // loadMove. (It was a `loading` yes/no beside an error text.) What the list
  // HOLDS is separate and survives a failed re-read: a list once loaded stays
  // on screen when the companion blinks.
  //   ask  — idle | loaded | failed → loading   (refused while already loading)
  //   got  — loading → loaded
  //   lost — loading → failed, `arg` = why, kept in the list's `errKey`
  //          ('err' by default; null when the list words its own failure)
  // A MESSAGE ON ITS WAY OUT (D.outbox): shown under the composer until the
  // companion has it. Its `state` is one of OUTBOX_STATES, changed only by
  // moveOutbox; a delivered message leaves the outbox altogether, so there is
  // no 'sent'.
  //   sending → failed   the companion refused it, or did not answer (`error`)
  //   failed  → sending  the reader pressed retry
  // Anything else is refused: a message already going is not sent twice.
  const OUTBOX_STATES = Object.freeze(['sending', 'failed']);
  const OUTBOX_MOVES = Object.freeze({ sending: ['failed'], failed: ['sending'] });
  const canOutboxMove = (e, next) => !!e && !!OUTBOX_MOVES[e.state] && OUTBOX_MOVES[e.state].indexOf(next) !== -1;
  function moveOutbox(e, next, error) {
    if (OUTBOX_STATES.indexOf(next) === -1) throw new Error('outbox: no such state ' + next);
    if (!canOutboxMove(e, next)) throw new Error('outbox: cannot go ' + (e && e.state) + ' → ' + next);
    e.state = next;
    e.error = next === 'failed' ? String(error || '') : '';
    return e;
  }
  // A MESSAGE LINE — the one line of small print under a control that says
  // how the last thing went: the library's (D.library.line) and the model
  // picker's (D.models.line). ONE shape, { text, tone }, `tone` one of
  // LINE_TONES, written only by setLine. (Each was a `note` text beside an
  // `err` that was sometimes the colour switch and sometimes the text.)
  //   'plain' — news, or work under way
  //   'bad'   — something went wrong; drawn in the failure colour
  // An empty line is always plain.
  const LINE_TONES = Object.freeze(['plain', 'bad']);
  const noLine = () => ({ text: '', tone: 'plain' });
  function setLine(holder, text, tone) {
    const t = tone == null ? 'plain' : tone;
    if (LINE_TONES.indexOf(t) === -1) throw new Error('message line: no such tone ' + tone);
    const words = String(text || '');
    holder.line = { text: words, tone: words ? t : 'plain' };
    return holder.line;
  }
  const LOAD_MODES = Object.freeze(['idle', 'loading', 'loaded', 'failed']);
  const LOAD_MOVES = Object.freeze({ ask: ['idle', 'loaded', 'failed'], got: ['loading'], lost: ['loading'] });
  const LOAD_TO = { ask: 'loading', got: 'loaded', lost: 'failed' };
  const loadMode = L => (L && LOAD_MODES.indexOf(L.load) !== -1 ? L.load : 'idle');
  const isLoading = L => loadMode(L) === 'loading';
  const canLoadMove = (L, move) => !!LOAD_MOVES[move] && LOAD_MOVES[move].indexOf(loadMode(L)) !== -1;
  function loadMove(L, move, arg, errKey) {
    if (!LOAD_MOVES[move]) throw new Error('list: no such move ' + move);
    if (!canLoadMove(L, move)) throw new Error('list: cannot ' + move + ' while ' + loadMode(L));
    L.load = LOAD_TO[move];
    if (move === 'lost' && errKey !== null) L[errKey || 'err'] = String(arg || '');
    return L;
  }
  const NEWCHAT_MODES = ['idle', 'confirm', 'reading', 'list', 'starting', 'opening'];
  // …and every way it changes, in one list (newChatMove refuses the rest):
  //   ask     — idle | list → confirm      ("+ new chat")
  //   decline — confirm → idle             ("no")
  //   start   — confirm → starting         ("yes")
  //   show    — idle | confirm → reading, or → list when the rows are known
  //   hide    — reading | list → idle      ("archive" pressed again)
  //   read    — the rows arrived (`arg` = rows): kept; reading → list
  //   unread  — the rows could not be read (`arg` = why): reading → list
  //   open    — list → opening, on row `arg`
  //   done    — starting | opening → idle; the archive is read afresh next time
  //   failed  — starting → idle, opening → list, with `arg` = why
  const NEWCHAT_MOVES = ['ask', 'decline', 'start', 'show', 'hide', 'read', 'unread', 'open', 'done', 'failed'];
  const NEWCHAT_FROM = {
    ask: ['idle', 'list'], decline: ['confirm'], start: ['confirm'],
    show: ['idle', 'confirm'], hide: ['reading', 'list'], open: ['list'],
    done: ['starting', 'opening'], failed: ['starting', 'opening'],
  };
  const newChatIdle = () => ({ mode: 'idle', index: null, list: null, err: '' });
  // The one way the value changes. Pure: (value, move, arg) → value. An
  // unknown move, or a move from a mode it does not start from, throws.
  // read/unread are never refused: the answer may land after the reader has
  // closed the chooser, and then it is only kept (or dropped).
  function newChatMove(nc, move, arg) {
    if (NEWCHAT_MOVES.indexOf(move) === -1) throw new Error('new chat: no such move ' + move);
    const cur = nc && NEWCHAT_MODES.indexOf(nc.mode) !== -1 ? nc : newChatIdle();
    const from = NEWCHAT_FROM[move];
    if (from && from.indexOf(cur.mode) === -1) throw new Error('new chat: cannot ' + move + ' while ' + cur.mode);
    const at = (mode, extra) => ({ ...cur, index: null, ...extra, mode });
    switch (move) {
      case 'ask': return at('confirm', { err: '' });
      case 'decline': return at('idle');
      case 'start': return at('starting', { err: '' });
      case 'show': return at(cur.list ? 'list' : 'reading', { err: '' });
      case 'hide': return at('idle', { err: '' });
      case 'read': return cur.mode === 'reading'
        ? at('list', { list: Array.isArray(arg) ? arg : [] })
        : { ...cur, list: Array.isArray(arg) ? arg : [] };
      case 'unread': return cur.mode === 'reading' ? at('list', { err: String(arg || '') }) : cur;
      case 'open': {
        const i = Number(arg);
        if (!Number.isInteger(i) || i < 0) throw new Error('new chat: open needs a row');
        return { ...cur, mode: 'opening', index: i, err: '' };
      }
      case 'done': return at('idle', { list: null, err: '' });
      default: return at(cur.mode === 'starting' ? 'idle' : 'list', { err: String(arg || '') });   // failed
    }
  }
  const newChatBusy = nc => !!nc && (nc.mode === 'starting' || nc.mode === 'opening');

  // ── a row's inline editor in the pages list ─────────────────────────────
  // Renaming a page and tagging it are one box under one row, so they are ONE
  // value, D.pages.row, never two fields. Its modes, named here:
  //   'none'   — the value is null: no row is being edited
  //   'rename' — the value is { kind: 'rename', url, text }: that row's name box
  //   'tag'    — the value is { kind: 'tag', url, text }: that row's tags box
  // `text` is what is in the box, kept as it is typed, so a refresh of the
  // list draws the box again with it — focused or not.
  const ROW_EDIT_MODES = ['none', 'rename', 'tag'];
  const rowEditMode = v => (v && (v.kind === 'rename' || v.kind === 'tag') ? v.kind : 'none');
  // …and every way it changes (rowEditMove refuses the rest):
  //   open  — anything → rename | tag, on one row, seeded with `text`
  //           (opening another row's box closes the one that was open)
  //   type  — rename | tag → the same, with the box's text as it now is
  //   close — anything → none (saved, cancelled, the filter changed)
  const ROW_EDIT_MOVES = ['open', 'type', 'close'];
  function rowEditMove(v, move, arg) {
    if (ROW_EDIT_MOVES.indexOf(move) === -1) throw new Error('row editor: no such move ' + move);
    if (move === 'close') return null;
    const a = arg || {};
    if (move === 'open') {
      if (a.kind !== 'rename' && a.kind !== 'tag') throw new Error('row editor: open needs rename or tag');
      if (!a.url) throw new Error('row editor: open needs a page');
      return { kind: a.kind, url: String(a.url), text: String(a.text == null ? '' : a.text) };
    }
    if (rowEditMode(v) === 'none') throw new Error('row editor: no row is being edited');
    return { ...v, text: String(a.text == null ? '' : a.text) };   // type
  }

  // ── one pop-up bubble's own state ────────────────────────────────────────
  // Each open bubble had three yes/no notes (stack fanned, dragged by hand,
  // started as a new comment). They are ONE value per thread now, B.how[id],
  // with two named parts:
  //   place — who chooses where it sits:
  //     'ours'    we chose it; a fan may choose again
  //     'growing' we chose it while it was a new comment; the answer growing
  //               it may choose again too (see onBubbleResize)
  //     'theirs'  the reader dragged it; nothing chooses again
  //   stack — its stack of cards: 'shut' (the newest card) or 'open' (fanned)
  // null is { place: 'ours', stack: 'shut' }.
  const BUB_PLACES = ['ours', 'growing', 'theirs'];
  const BUB_STACKS = ['shut', 'open'];
  // …and every way it changes (bubbleHowMove refuses the rest):
  //   drag   — the reader moved it: place → theirs
  //   adopt  — the new comment became its thread: ours → growing
  //   close  — the bubble was shut: growing → ours (the rest is kept)
  //   fan    — stack shut → open
  //   unfan  — stack open → shut
  //   forget — back to null (a new comment on another passage)
  const BUB_HOW_MOVES = ['drag', 'adopt', 'close', 'fan', 'unfan', 'forget'];
  const bubHow = h => ({
    place: h && BUB_PLACES.indexOf(h.place) !== -1 ? h.place : 'ours',
    stack: h && BUB_STACKS.indexOf(h.stack) !== -1 ? h.stack : 'shut',
  });
  function bubbleHowMove(h, move) {
    if (BUB_HOW_MOVES.indexOf(move) === -1) throw new Error('bubble: no such move ' + move);
    if (move === 'forget') return null;
    const cur = bubHow(h);
    switch (move) {
      case 'drag': return { ...cur, place: 'theirs' };
      case 'adopt': return cur.place === 'theirs' ? cur : { ...cur, place: 'growing' };
      case 'close': return cur.place === 'growing' ? { ...cur, place: 'ours' } : cur;
      case 'fan':
        if (cur.stack !== 'shut') throw new Error('bubble: the stack is already open');
        return { ...cur, stack: 'open' };
      default:   // unfan
        if (cur.stack !== 'open') throw new Error('bubble: the stack is already shut');
        return { ...cur, stack: 'shut' };
    }
  }

  // ── typing with an input method (Japanese, Chinese, accents…) ────────────
  // While the reader is choosing a character with an input method, the
  // browser is "composing": the half-made text is in the box, and Enter, the
  // arrows and Esc belong to the input method, not to us. A rebuild of the
  // box in that moment would cut the half-made text short, so a redraw waits
  // until the character is chosen. ONE value, D.ime. Its modes, named here:
  //   'none'      — null: nothing is being composed
  //   'composing' — { mode, el }: a character is being chosen in box `el`
  //   'held'      — { mode, el }: …and a redraw is waiting for it to finish
  const IME_MODES = ['none', 'composing', 'held'];
  const imeMode = v => (v && (v.mode === 'composing' || v.mode === 'held') ? v.mode : 'none');
  // …and every way it changes (imeMove refuses the rest):
  //   start — none → composing, in one box
  //   hold  — composing | held → held (a redraw was asked for)
  //   end   — anything → none: the character was chosen, or the box lost the
  //           focus or left the page; never refused
  const IME_MOVES = ['start', 'hold', 'end'];
  function imeMove(v, move, el) {
    if (IME_MOVES.indexOf(move) === -1) throw new Error('typing: no such move ' + move);
    if (move === 'end') return null;
    const mode = imeMode(v);
    if (move === 'start') {
      if (mode !== 'none') throw new Error('typing: a character is already being chosen');
      if (!el) throw new Error('typing: start needs a box');
      return { mode: 'composing', el };
    }
    if (mode === 'none') throw new Error('typing: nothing is being composed');
    return { mode: 'held', el: v.el };   // hold
  }
  // Is this key press part of choosing a character? (229 is what a browser
  // reports for a key the input method has taken.)
  const composingKey = e => !!e && (e.isComposing === true || e.keyCode === 229);

  // ── a landing at the foot, kept while late content grows ─────────────────
  // Landing at the newest message (a chat that has just arrived, a stack
  // fanned open, the "new reply" pip) is a scroll to the foot at that moment.
  // A picture or a formula in the newest reply that finishes drawing a moment
  // later makes the conversation taller, and the reader is left a little
  // short of the bottom. So the landing is KEPT — re-made whenever what is
  // under it changes height — until the reader scrolls for themselves. ONE
  // value, D.footKeep. Its modes, named here:
  //   'none'   — null: no landing is being kept
  //   'card'   — { kind: 'card', id, at }: the panel's card of conversation
  //              `id` (landAtFoot), in its pane
  //   'bubble' — { kind: 'bubble', id, at }: the stack of bubble `id`
  // `at` is the scroll offset the landing left, or null. A scroller found
  // somewhere else, and not at its foot, has been scrolled by the reader (by
  // any means — a gesture this file does not listen for included).
  const FOOT_MODES = ['none', 'card', 'bubble'];
  const footMode = v => (v && (v.kind === 'card' || v.kind === 'bubble') ? v.kind : 'none');
  // …and every way it changes (footMove refuses the rest):
  //   land  — anything → card | bubble: the reader was just put at a foot
  //   letgo — anything → none: the reader scrolled, asked for older
  //           messages, or the place is gone or hidden; never refused
  const FOOT_MOVES = ['land', 'letgo'];
  function footMove(v, move, arg) {
    if (FOOT_MOVES.indexOf(move) === -1) throw new Error('foot: no such move ' + move);
    if (move === 'letgo') return null;
    const a = arg || {};
    if (a.kind !== 'card' && a.kind !== 'bubble') throw new Error('foot: land needs a card or a bubble');
    if (a.id == null || a.id === '') throw new Error('foot: land needs which one');
    const at = Number(a.at);
    return { kind: a.kind, id: String(a.id), at: Number.isFinite(at) ? at : null };
  }

  // ── @-mentions: completing the handle you are typing ─────────────────────
  // Mentions are the only way to summon a bot and they work anywhere in a
  // message, so the completion follows the CARET, not the start of the box.
  // Both halves are pure and unit-tested (test/mentions.test.mjs): what token
  // is being typed, and which handles match it.
  const HANDLE_CHAR = /[A-Za-z0-9_-]/;
  // The character before an "@" decides whether it is a mention at all. A
  // handle starts a word: after whitespace, at the very beginning, or after
  // the punctuation people actually type in front of one. Anything else —
  // crucially a letter or digit — makes it an email address or a path, and
  // those must be typeable without a menu appearing over them.
  const MENTION_OPENER = /[\s(\[{"'“‘*_>~,;:/-]/;

  // The @-token the caret is sitting in, or null. `start` is the "@" itself,
  // `end` the caret: replacing [start, end) is what completing means.
  function mentionToken(text, caret) {
    const s = String(text == null ? '' : text);
    const at = Math.max(0, Math.min(Number(caret) || 0, s.length));
    let i = at;
    while (i > 0 && HANDLE_CHAR.test(s[i - 1])) i--;
    if (i === 0 || s[i - 1] !== '@') return null;
    const start = i - 1;
    if (start > 0 && !MENTION_OPENER.test(s[start - 1])) return null;
    return { start, end: at, query: s.slice(i, at) };
  }

  // What can be typed in a composer here, one line each: the /help popup and
  // the autocomplete menu both read this. It is the controller's own table
  // (core/botference.py COMMAND_HELP, the rows scoped "plugin"), which the
  // companion relays live on the `models` event as `commands`; this copy is
  // what the drawer knows before the bridge has spoken, or if it never does.
  // Only the commands this drawer itself acts on are here — anything else
  // typed with a "/" goes to the bots as an ordinary message about the page.
  const FALLBACK_COMMANDS = [
    {"cmd": "@claude", "args": "<msg>", "hint": "Send to Claude only", "group": "Talking to the bots", "scope": ["tui", "council", "plugin"]},
    {"cmd": "@codex", "args": "<msg>", "hint": "Send to Codex only", "group": "Talking to the bots", "scope": ["tui", "council", "plugin"]},
    {"cmd": "@all", "args": "<msg>", "hint": "Send to both bots", "group": "Talking to the bots", "scope": ["tui", "council", "plugin"]},
    {"cmd": "/parallel", "args": "<prompt>", "hint": "Both answer at once, neither seeing the other's reply", "group": "Talking to the bots", "scope": ["tui", "council", "plugin"]},
    {"cmd": "/lasso", "args": "<words|path|link>", "hint": "Find your pages, chats and files — or paste a link", "group": "Talking to the bots", "scope": ["tui", "council", "plugin"]},
    {"cmd": "/draft-blog", "args": "[what to write]", "hint": "Create a blog draft and start its local preview", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/tk", "args": "<instruction>", "hint": "Claude writes this passage when you send; /tk(…) inline", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/tk-claude", "args": "<instruction>", "hint": "Claude writes this passage; /tk-claude(…) inline", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/tk-codex", "args": "<instruction>", "hint": "Codex writes this passage; /tk-codex(…) inline", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/tkimpyrt-claude", "args": "<pasted text>", "hint": "Marks text you pasted from Claude; /tkimpyrt-claude(…)", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/tkimpyrt-codex", "args": "<pasted text>", "hint": "Marks text you pasted from Codex; /tkimpyrt-codex(…)", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/quote", "args": "", "hint": "Alone on a line: the quoted passage goes there in a blyg post", "group": "Talking to the bots", "scope": ["plugin"]},
    {"cmd": "/help", "args": "", "hint": "This list", "group": "Help", "scope": ["tui", "council", "plugin"]},
  ];
  // the plugin's share of a table (live or fallback), in the table's order
  function pluginCommands(list) {
    const rows = (Array.isArray(list) && list.length) ? list : FALLBACK_COMMANDS;
    return rows.filter(r => r && r.cmd && (!Array.isArray(r.scope) || r.scope.indexOf('plugin') !== -1));
  }
  // …and its slash commands, in the menu's shape: the word without the "/"
  function slashList(list) {
    return pluginCommands(list).filter(r => r.cmd[0] === '/')
      .map(r => ({ cmd: r.cmd.slice(1), args: r.args || '', hint: r.hint || '' }));
  }
  // The slash command being typed at the START of a composer, or null. Only
  // the first word of the box, only when it begins with "/", so a "/" in prose
  // ("either/or") is left alone — same discipline as MENTION_OPENER.
  const SLASH_COMMANDS = slashList();
  function slashToken(text, caret) {
    const s = String(text == null ? '' : text);
    const at = Math.max(0, Math.min(Number(caret) || 0, s.length));
    const m = /^\/([a-z]*)$/i.exec(s.slice(0, at));
    if (!m || /\S/.test(s.slice(at))) return null;   // caret must be at the end of the command word
    return { start: 0, end: at, query: m[1] };
  }
  // `list` is the live command table when the drawer has one; without it the
  // fallback copy answers. A bare "/" offers every command.
  function slashCandidates(query, list) {
    const q = String(query || '').toLowerCase();
    return slashList(list).filter(c => c.cmd.indexOf(q) === 0);
  }
  // A typed "/help" (or just "help") is for the reader, not the bots
  const HELP_CMD = /^\/?help$/i;
  // the one-line hint for an @handle, when the table has a row for it
  function mentionHint(handle, list) {
    const row = pluginCommands(list).find(r => r.cmd === '@' + handle);
    return row ? row.hint || '' : '';
  }
  // the popup's rows, grouped in the table's own order: [{name, rows}]
  function helpGroups(list) {
    const out = [];
    for (const r of pluginCommands(list)) {
      const name = r.group || '';
      let g = out.find(x => x.name === name);
      if (!g) out.push(g = { name, rows: [] });
      g.rows.push({ cmd: r.cmd, args: r.args || '', hint: r.hint || '' });
    }
    return out;
  }

  // Who can be summoned: whatever agents the drawer knows about, plus @all,
  // filtered by what has been typed so far (case-insensitive prefix). The
  // agents are never hardcoded here — the caller passes what the companion
  // said — but @all is always on the list, because it always works.
  function mentionCandidates(agents, query) {
    const q = String(query || '').toLowerCase();
    const out = [];
    for (const a of [...(agents || []), 'all']) {
      const h = String(a || '').trim().toLowerCase();
      if (!h || out.indexOf(h) !== -1) continue;
      if (h.indexOf(q) === 0) out.push(h);
    }
    return out;
  }

  // Official agent logomarks for the header presence cluster — the same Simple
  // Icons path data the review UI uses (frontends/review/assets/review.js), so
  // the two surfaces show the identical avatars.
  const MARKS = {
    claude: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M17.3041 3.541h-3.6718l6.696 16.918H24Zm-10.6082 0L0 20.459h3.7442l1.3693-3.5527h7.0052l1.3693 3.5528h3.7442L10.5363 3.5409Zm-.3712 10.2232 2.2914-5.9456 2.2914 5.9456Z"/></svg>',
    codex: '<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor"><path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z"/></svg>',
  };
  // One circle per agent engaged in the turn. `working` = the ring spins in that
  // agent's colour; anyone else in the turn stays dimmed and still. No visible
  // text — the state is the tooltip.
  function avatarHtml(agent, working) {
    const label = agent + ' — ' + (working ? 'working…' : 'waiting…');
    return `<span class="avatar-ring${working ? ' working' : ''}" data-agent="${agent}"` +
      ` style="--author:var(--${agent})" title="${label}" aria-label="${label}">` +
      `<span class="avatar">${MARKS[agent]}</span></span>`;
  }

  // The Obsidian mark, inline so it needs no web_accessible_resource and no
  // network. Static, authored markup — the only HTML string in the file that
  // is not escaped user data.
  const OBSIDIAN_SVG =
    '<svg class="obs" viewBox="0 0 100 120" fill="none" aria-hidden="true" focusable="false">' +
    '<polygon points="50,0 85,35 75,120 25,120 15,35" fill="#7C3AED"/>' +
    '<polygon points="50,0 85,35 50,45" fill="#8B5CF6"/>' +
    '<polygon points="50,0 15,35 50,45" fill="#6D28D9"/>' +
    '<polygon points="15,35 25,120 50,45" fill="#5B21B6"/>' +
    '<polygon points="85,35 75,120 50,45" fill="#A78BFA"/>' +
    '<polygon points="25,120 75,120 50,45" fill="#7C3AED"/></svg>';

  // Two stacked sheets: the header's own glyph for "every page you have
  // annotated". Stroked in currentColor so it inherits the icon button's
  // hover/active colour like the ⚙ and ✕ next to it.
  // A speech bubble: "there are bots in this one". Muted, stroked in
  // currentColor like the header's own glyphs, and never a second colour —
  // the row is a destination, not a status board.
  const CHAT_TIP = 'has a bot chat';
  const CHAT_SVG =
    '<svg class="cico" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" ' +
    'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M13.6 9.2A1.9 1.9 0 0 1 11.7 11H6.2L3 13.4V4.6A1.9 1.9 0 0 1 4.9 2.8h6.8a1.9 1.9 0 0 1 1.9 1.8z"/>' +
    '</svg>';

  // The braid — the plugin's own mark, the one on the extension icon and the
  // share card, and the way into its own list of pages. It replaces a stacked-
  // pages outline that read as a copy icon, which is not what this button does.
  //
  // Drawn the way icons/make-icons.mjs draws the 16px tile (VARIANTS, min:0):
  // HALF a turn, one crossing, three fat strands, no bloom and no flares —
  // everything the full braid does is illegible at row scale. The casing is
  // painted in the drawer's own background so over/under reads in both themes,
  // and the strand order (codex, you, claude) is what makes the crossing a
  // crossing rather than three lines meeting.
  //
  // The strands are --mark-* and NOT the speaker colours: this is the mark on
  // the toolbar button, rasterised from those exact values, and it must look
  // the same in both themes even though who-is-speaking does not.
  const BRAID_STRANDS = [
    ['codex', 'M12.07 17.2L11.38 15.67L10.43 14.13L9.27 12.6L8 11.07L6.71 9.53L5.5 8L4.47 6.47L3.7 4.93L3.26 3.4L3.15 1.87L3.39 0.33L3.93 -1.2'],
    ['you', 'M8 17.2L9.24 15.67L10.42 14.13L11.47 12.6L12.3 11.07L12.82 9.53L13 8L12.82 6.47L12.3 4.93L11.47 3.4L10.42 1.87L9.24 0.33L8 -1.2'],
    ['claude', 'M3.93 17.2L3.39 15.67L3.15 14.13L3.26 12.6L3.7 11.07L4.47 9.53L5.5 8L6.71 6.47L8 4.93L9.27 3.4L10.43 1.87L11.38 0.33L12.07 -1.2'],
  ];
  const BRAID_SVG =
    '<svg class="pico braid" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" ' +
    'stroke-linecap="round" stroke-linejoin="round">' +
    BRAID_STRANDS.map(([name, d]) =>
      `<path d="${d}" stroke="var(--bg)" stroke-width="3.4"/>` +
      `<path d="${d}" stroke="var(--mark-${name})" stroke-width="2"/>`).join('') +
    '</svg>';
  const PAGES_SVG = BRAID_SVG;
  // A folder with a tab: "file this somewhere". Deliberately not a pin or a
  // star — filing a page under a project is putting it WITH other things,
  // not marking it.
  const FILEIN_SVG =
    '<svg class="pico" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" ' +
    'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<path d="M1.8 4.2a1 1 0 0 1 1-1h3.2l1.4 1.6h4.8a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H2.8a1 1 0 0 1-1-1z"/>' +
    '<path d="M8 7.4v4M6 9.4h4"/></svg>';

  // ---- dictation: the pure parts (test/mic.test.mjs) ----------------------
  // A microphone, drawn in the same 16px line style as the other icons.
  const MIC_SVG =
    '<svg class="pico" viewBox="0 0 16 16" aria-hidden="true" focusable="false" fill="none" ' +
    'stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">' +
    '<rect x="5.8" y="1.6" width="4.4" height="7.8" rx="2.2"/>' +
    '<path d="M3.4 7.4a4.6 4.6 0 0 0 9.2 0M8 12v2.4M5.8 14.4h4.4"/></svg>';
  const MIC_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  const MIC_MAX_MS = 15 * 60 * 1000;
  // The first recording format this browser can make, in order of preference
  // (Chrome and Firefox: webm/opus; Safari on iPhone and Mac: mp4). '' means
  // let the browser choose.
  function pickAudioMime(MR) {
    if (!MR || typeof MR.isTypeSupported !== 'function') return '';
    for (const m of MIC_TYPES) { try { if (MR.isTypeSupported(m)) return m; } catch (_) { /* next */ } }
    return '';
  }
  // A data: URL's payload — what FileReader.readAsDataURL gives, minus the
  // "data:audio/webm;base64," in front
  const dataUrlPayload = u => { const t = String(u || ''); const i = t.indexOf(','); return i < 0 ? '' : t.slice(i + 1); };
  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(dataUrlPayload(fr.result));
      fr.onerror = () => reject(fr.error || new Error('could not read the recording'));
      fr.readAsDataURL(blob);
    });
  }
  // Dictated words put where the caret was (replacing a selection), with a
  // space either side when they would otherwise run into the text around them.
  function spliceDictation(value, start, end, text) {
    const v = String(value || ''), t = String(text || '').trim();
    let a = Number.isInteger(start) ? Math.max(0, Math.min(start, v.length)) : v.length;
    let b = Number.isInteger(end) ? Math.max(a, Math.min(end, v.length)) : a;
    if (!t) return { value: v, caret: b };
    const before = v.slice(0, a), after = v.slice(b);
    const pre = before && !/\s$/.test(before) ? ' ' : '';
    const post = after && !/^\s/.test(after) ? ' ' : '';
    return { value: before + pre + t + post + after, caret: (before + pre + t).length };
  }
  // The sentence a failure to open the microphone deserves
  function micErrorText(e) {
    const n = e && e.name;
    if (n === 'NotAllowedError' || n === 'SecurityError') return 'microphone permission was refused';
    if (n === 'NotFoundError') return 'no microphone found';
    return 'could not start the microphone';
  }

  function create(opts) {
    opts = opts || {};
    const cb = name => (...args) => (typeof opts[name] === 'function' ? opts[name](...args) : undefined);
    // The running notes on THIS document, only where the page hands one over (a paper or a book, never an ordinary web page): the tick and the
    // line are the companion's own answer (POST /doc-notes), held in one model with one named state (docnotes.js). Nothing here is stored.
    const docNotes = (opts.docNotes && DN && opts.docNotes.kind && typeof opts.docNotes.call === 'function')
      ? DN.create({ kind: opts.docNotes.kind, call: opts.docNotes.call, onChange: () => { if (D && D.mounted) render(); } }) : null;
    // Was this click the person's? The browser says so (isTrusted) and a page's dispatchEvent cannot. A test harness has no real clicks and
    // passes its own answer (opts.isTrusted).
    const isTrustedEvent = e => (typeof opts.isTrusted === 'function' ? !!opts.isTrusted(e) : !!(e && e.isTrusted === true));
    // the companion's origin, for the one kind of link that names a file on it
    if (opts.filesBase) FILES_BASE = String(opts.filesBase).replace(/\/+$/, '');

    // Site capabilities (content.js's adapter). Only `highlights` so far, and
    // everything that reads it is one branch — the shape is here so the next
    // adapter can turn something else off without a redesign.
    const CAPS = Object.assign({ highlights: true, strike: false }, opts.capabilities || {});
    const NOHL = 'highlights aren’t supported on this site — use Page chat';

    // A page that carries its own margin commenting (content.js's
    // REVIEW_UI_MARKER — the review engine's build, or a review-doc
    // `*.review.html`). This is a property of the DOM, not of the site, so it
    // arrives separately from CAPS and can change while the drawer is up: the
    // reader may decide, once per page, to hand the margin back to the page's
    // own commenting (`pageOwns`).
    //
    // Standing down is NARROW on purpose. It withdraws exactly two things —
    // the selection pill and the ability to start a thread — and nothing else.
    // Page chat, the archive, the tasks card, the project header, send-review
    // and every thread already on this page carry on untouched, because a
    // conversation already in flight is not undone by whose pill is showing.
    const RH = Object.assign({ hosts: false, pageOwns: false }, opts.reviewHost || {});
    const standDown = () => RH.hosts && !!RH.pageOwns;

    // TRACK CHANGES ON THE PAGE. content.js owns the markup and the storage;
    // this is only the switch and the fact that there is anything to switch.
    // `threads` is the list of thread ids currently carrying (or entitled to
    // carry) inline markup — the control does not render at all when it is
    // empty, because a toggle for a thing that is not on the page is clutter
    // in the one pane the reader came to for their comments.
    //
    // `approx` is the open suggestion cards whose on-page preview stands on
    // their THREAD's passage, because the source wording they quote is not
    // on the page as written (anchor.js paintProposal, fallback 2). The card
    // says so in one line, so the strike on the page is not mistaken for the
    // words the accept will replace.
    const TC = { on: opts.trackChanges !== false, threads: [], approx: [] };

    // THE COMMENTS THE DOCUMENT ARRIVED WITH. On a PDF opened in the plugin's
    // own viewer, content.js reports what the FILE already carries — Acrobat
    // highlights, Preview sticky notes, somebody else's margin — and how many
    // of them this page has not taken in yet. Nothing here reads a PDF: this
    // is a count, an offer and a button.
    //
    //   total    comments found in the file
    //   pending  of those, the ones not already imported (origin, store.mjs)
    //   canExport  this page can be written back OUT as an annotated copy
    //   dismissed  the reader said "not now" — for this tab, and no longer
    //   out       the LAST WRITE OUT, as a card: {kind:'busy'|'ok'|'err', …}.
    //             The export used to report only into the footbar, which is a
    //             12px grey line at the far bottom of a panel whose top is
    //             where the reader just clicked — so a save that worked and a
    //             save that failed looked identical, which is to say like
    //             nothing at all. It says so where the decision was made.
    const PDF = { total: 0, pending: 0, canExport: false, dismissed: false,
                  busy: false, note: '', err: '', out: null };
    // How long a freshly minted strikeout says it is fresh. Long enough to
    // catch the eye of someone who was reading somewhere else in the column,
    // short enough that it is gone before it becomes part of the furniture.
    const ARRIVED_MS = 4000;

    const D = {
      page: null,          // the page record from /page
      // the review round in flight, exactly as the companion broadcasts it.
      // Never computed here: the companion owns the queue, so a tab that was
      // closed for half the round still comes back to the truth (see /round).
      round: null,
      // The markdown draft behind a locally-served page of the reader's own
      // site (GET /blog-page), or null — which is every page but those. Never
      // computed here either: which file a url renders from is a question only
      // the companion can answer, because only it can read the repo.
      blog: null,
      orphans: {},         // threadId -> bool (content.js's live anchoring verdict)
      // stream_id -> {who, target, text, shown, done}. `text` is everything
      // RECEIVED; `shown` is how much of it the reader has been shown so far
      // (see the typewriter drain). Instant mode never reads `shown`.
      streams: {},
      // the thread a Send is holding in view, if any (holdOn/holdInView).
      // Never set by anything arriving — only by the reader's own Send — and
      // cleared by the reader's next deliberate act.
      hold: null,
      // the conversation owed one landing at its foot (landPending), or null.
      // Only ever PAGE_TARGET today: a chat that has just arrived.
      land: null,
      // a landing at the foot that is being kept while late content (a
      // picture, a formula) grows the conversation (FOOT_MODES), changed only
      // by moveFoot
      footKeep: null,
      // 'type' | 'instant' — how a live answer arrives on screen (TYPE_TIP).
      // NOT named `typing`: the public surface is Object.assign'd onto this
      // very object and carries a `typing()` reader, which would eat the field.
      typeMode: 'type',
      // 'panel' | 'bubbles' — where a click on a highlight takes the reader.
      // Default 'panel', which is the drawer this has always opened.
      bubbles: 'panel',
      // target -> where that chat's bot turn stands (TURN_MODES): its mode,
      // and while working who is on it (`agents` as turn-start named them,
      // `live` as seen streaming, `speaker` most recently, `watching` the video
      // Gemini is watching for it). Nothing but moveTurn writes it.
      turns: {},
      // the stamp moveTurn hands every boundary. The companion pumps its queue
      // from inside the call that answers the POST, so `turn-start` regularly
      // beats {queued:true} back to us; a send whose chat has moved since it
      // left has missed its window to say "queued".
      turnClock: 0,
      // target -> status line {text, err}: a refusal, an error — a message
      // about the chat that survives the turn. Waits are the turn's, not this.
      notes: {},
      // the open @-menu, if any: {target, start, end, caret, items, index}
      mention: null,
      // 'all' | 'comments' — which export the crystal will run, remembered
      // across sessions by content.js (setExportMode) and changed by choosing
      exportMode: 'all',
      // Is this page a Blygger post? `mode` is one of config.js BLYG_MODES and
      // changes only through blygSet; `url` is the page it is about, `since`
      // when the asking began, `info` the answer's site and post (blyg and
      // blyg-site only). See askBlyg.
      blyg: { mode: 'unknown', url: '', since: '', info: null },
      // Publish as blyg: what the dialog is showing. `view` is one of config.js PUB_VIEWS, changed only by pubGo (which asks
      // config.js pubMove); `run` is the companion's run as last heard (blyg-run.mjs; the drawer never works a run out for
      // itself); `thread`/`scope` what the owner chose; `error` a refusal's words; `poll` the refresh timer (not a mode).
      // `opener` says who put the dialog up (PUB_OPENERS: a start of this drawer's, the owner's plane on a thread, or the drawer
      // finding a run when it opened); `ask` is a second confirmation pending (PUB_ASKS); `pic` the picture of the draft
      // ({ state: config.js PUB_PIC_STATES, moved only by pubPic; image; tries }). `join` is where a new comment goes when an earlier
      // post from this page can take it (config.js PUB_JOINS, moved only by pubJoin); `earlier` that post as the companion named it
      // ({ title, version }), a fact shown in the choice. `outside` is the question asked when the post was changed outside the plugin
      // (config.js PUB_OUTSIDE, moved only by pubOutside); `lost` the companion's count of lines that would go (a fact). `extent` is how
      // much of the thread (config.js PUB_EXTENTS, moved only by pubExtent); `upto` the chosen message's time stamp (a fact of `upto`).
      pub: { view: 'closed', run: null, thread: '', scope: '', error: '', poll: 0, shown: '', opener: 'plane', ask: 'none', pic: { state: 'none', image: '', tries: 0, timer: 0 },
        join: 'none', earlier: null, outside: 'none', lost: 0, file: '', mine: '', extent: 'whole', upto: '', queue: null,
        // the post's prompts choice in the box (PROMPT_CHOICES), the owner's last choice for a brand-new post, remembered (blygPrompts),
        // and the companion's facts about the post a press would change (`own`: this thread's published post; `earlier` carries the same)
        prompts: 'locked', promptsLast: 'locked', own: null },
      // the one quiet line that says an inline /tk passage publishes as a block of its own: TK_BLOCK_HINTS (unseen | said), moved by
      // tkHintMove (said once per drawer, never again)
      tkBlockHint: 'unseen',
      // which pop-over is open (POPOVERS): one value, changed by setPopover
      popover: 'none',
      // which agent block (a /tk gap) is being edited by hand: its key, or
      // null; changed only by setGapEdit
      gapEdit: null,
      // the agent blocks whose instruction the reader has opened (gapKeyOf keys); changed only by the `toggle` event of their <details>
      gapWhy: new Set(),
      // The council projects this page is filed under, and the roster the
      // picker lists. `filed` is the authority (it comes back from every
      // POST); `list` is fetched once per open and kept. `declined` holds the
      // ts of any bot suggestion the reader said no to — per tab, never
      // persisted: saying no to a suggestion is not a fact about the page.
      projects: { list: null, filed: [], load: 'idle', err: '', busy: '',
                  declined: [], roots: [], newOpen: false, started: [] },
      // ---- lasso (SPEC "lasso — bringing what you have read and said…") ---
      // What a `/lasso …` just found, and where to draw it. Offers only:
      // `results` is thrown away by "dismiss", by the next search and by
      // leaving the page, because a search is not a fact about anything. What
      // is ATTACHED is not here at all — it lives on the page record, which is
      // why it survives a reload. `declined` holds the ts of a bot's `lasso:`
      // offer the reader waved away, per tab, exactly like `projects.declined`.
      // `done` is the one-line "attached “…”" a link lasso leaves behind when
      // everything went through (doLassoLinks); it clears itself.
      lasso: { target: '', query: '', results: [], head: '', err: '', busy: '',
               searching: '', declined: [], done: '' },
      warn: '',            // page-chat warning banner (setWarning), '' = none
      drafts: {},          // target -> composer text, preserved across renders
      dict: {},            // target -> the last dictation's { raw, tidy, shown }
      // the message being edited and its draft (editMove): null, or
      // { target, ts, author, text, start, end }. Nothing but moveEdit writes it.
      edit: null,
      // WHO THE NEXT MESSAGE IN A THREAD IS FOR — the composer's pill row.
      // target -> 'none'|'claude'|'codex'|'all', set by clicking a pill and by
      // sending a message that typed a tag. UNSET is the normal state and does
      // not mean "nobody": it means the thread's own sticky address answers
      // (stickyRouteOf), which is what makes a reopened drawer show the same
      // pill lit that the reader left lit.
      routes: {},
      // OPTIMISTIC SEND (round 5). A message the user has committed to but the
      // companion has not confirmed lives here, not in the composer: it is
      // rendered as a real (dimmed, spinner-bearing) message in its thread the
      // instant Send is pressed, and the composer empties. On success it is
      // dropped and the server's own copy takes its place; on failure it stays
      // put with a retry, so the text is never in limbo and never lost.
      outbox: {},          // target -> [{id, text, state (OUTBOX_STATES, via moveOutbox), error, seen}]
      sendLock: {},        // target -> true for the synchronous span of a send
      pending: null,       // {quote, prefix, suffix} while composing a new thread
      confirm: null,       // threadId whose "delete thread?" confirm is showing
      // {key:"target|ts", ok} for ~1.4s after a message was copied, so the
      // confirmation survives a render() landing on top of it
      copied: null,
      toolsOpen: {},       // tool-activity disclosure key -> expanded
      moreOpen: {},        // "▸ more" disclosure key (target|ts|more) -> expanded
      codeOpen: {},        // a long code block's fold (target|ts|block) -> unfolded
      // ---- running a ```python block (setCanRun / onRun) ----------------
      // The button exists only where the companion says it does: owner, and
      // not switched off in config.json. Guests never see it and would be
      // refused if they did.
      canRun: false,
      runState: {},        // "target|ts|block" -> 'running'
      runErr: {},          // …-> a refusal to show under that block
      runOpen: {},         // …-> the reader opened a long stdout
      figs: {},            // "runId|name" -> data: url (fetched through the worker)
      figLoading: {},      // …-> a fetch is in flight
      light: null,         // the open lightbox's src, or null
      // target (a chat or a comment thread) -> where its window starts
      // (msgWindowPlan): absent is 'newest', { key, at } is 'from'. In memory
      // for the session only, and nothing but moveMsgWindow writes it.
      msgWin: {},
      // ---- the tasks card ------------------------------------------------
      // The newest checklist on this page, wherever it lives, pinned at the
      // top of both panes. DERIVED: `tasks` is recomputed from the record by
      // every render() and holds nothing of its own —
      // {target, thread, msg, key} or null. `tasksOpen` is the fold, session
      // only, like every other reading position in here.
      tasks: null,
      tasksOpen: true,
      // ---- the PROJECT's own list ----------------------------------------
      // Not derived and not this page's: projects/<id>/TASKS.md, parsed by
      // the companion and delivered on `project.tasks`. It outlives every
      // conversation in the project — the bots extend, tick and prune it —
      // and it is READ-ONLY here, because nothing in this drawer owns that
      // file and a tick would mean rewriting somebody else's markdown.
      ptasksOpen: true,
      // ---- resolved threads ---------------------------------------------
      // The main list is what still needs the reader; everything they have
      // marked handled drops into one collapsed section at the bottom. Both
      // pieces of state are for the session only: which section is open and
      // which digest cards have been unfolded are reading positions, not
      // decisions — the decision (resolved / not) lives in the record.
      resolvedOpen: false,   // the "Resolved (N)" section is expanded
      // …the "Ready for review (N)" section, OPEN by default — unlike the
      // archive, whose whole point is to be out of the way, this section is
      // the thing the reader came back to the page to look at
      readyOpen: true,
      // WHICH SLICE the Comments pane is showing (COMMENT_PILLS): 'all',
      // 'notes' or 'bots'. Nothing but setCommentPill writes it. Remembered
      // per page (PILL_KEY) and read back by setPage on a change of page.
      commentPill: 'all',
      // threadId -> 'held' (HOLD_STATES; absent = 'free'): a thread kept on
      // screen under a pill it no longer fits, because it changed kind while
      // the reader was looking. Nothing but moveHold writes it.
      pillHolds: {},
      // the ids the last Comments render drew under the current pill — a
      // record of what was on screen, not a mode: it is how a render notices
      // a thread LEAVING the pill, which is the one moment a hold is made.
      // Emptied with the holds whenever the pill or the page changes.
      pillShown: {},
      resolvedCards: {},     // threadId -> the full thread under its digest is open
      // threadId -> the ONE request out on it (THREAD_REQS: resolving /
      // addressing / marking), changed only by setThreadReq; absent = none
      threadReq: {},
      // ---- the strikeout, arrived at rather than chosen ------------------
      // `strikes` is the OTHER path — a bot's `strike:` suggestion:
      //   busy      the ts of the reply whose chip is mid-flight
      //   declined  the ts of any suggestion the reader said no to. Per tab and
      //             never persisted, exactly like a declined filing: saying no
      //             to a suggestion is not a fact about the page.
      //   made      ts -> the id of the strike that chip minted, so the chip's
      //             "view" knows where to go for the rest of the session
      //   arrived   threadId -> true for a few seconds after a strike is minted,
      //             which is the whole of the arrival affordance. Never scrolls
      //             anything: arriving content does not steal the view.
      //   updated   ts -> true where that chip did not MINT the strike but
      //             rewrote the note on one already there, so the chip can say
      //             which of the two things the reader's click actually did
      strikes: { busy: '', declined: [], made: {}, arrived: {}, updated: {} },
      // ---- the question vault -------------------------------------------
      // "This is interesting — make a question of it." One click; a bot writes
      // the card; it is asked back weeks later in the reading room's /quiz.
      // The reader never edits a card and never chooses its format, so there
      // is nothing here but the state of a click in flight:
      //   busy      threadId (or '__sel__' for a bare selection) mid-flight
      //   declined  the ts of any bot offer the reader said no to — per tab,
      //             never persisted, exactly like a declined filing
      //   made      ts -> the card id that offer produced, for the session
      //   revised   ts -> true where that reply's block REWROTE a card rather
      //             than filing one; the chip must say which happened, and the
      //             reader should never have to work it out
      //   note      the one line the drawer says about the last capture
      //   due       how many are waiting in the vault, for the header button
      //   threads   thread id -> how many memories that thread has minted, for
      //             the card's own quiet line back into the quiz
      questions: { busy: '', declined: [], made: {}, revised: {}, note: null, due: 0, threads: {} },
      // ---- suggested edits to a blog post --------------------------------
      // The bots propose; the reader accepts or refuses; only then does the
      // markdown behind this page move. Almost nothing lives here, and that is
      // deliberate: a card's STATE is on the card, in the record, because it
      // survives a reload — and this page is about to reload, because that is
      // what accepting one does.
      //   busy   the card id (or the message ts, for an Accept all) in flight
      //   note   the one line a sweep leaves behind: what applied, what stopped
      //          it, what was left. Keyed by the message it belongs to so it
      //          cannot end up under somebody else's reply.
      suggest: { busy: '', note: null },
      // ---- the Memorize tab: the vault, where the reading is -------------
      // The quiz at memorizer.botference.com is the everything-bank — concepts,
      // on a phone, away from the Mac. This is the other half: revising THIS
      // page (or the project it is filed in) in the column beside it, while
      // the argument that produced the questions is still open. It answers
      // through the same /quiz-answer as the scriptless page, so there is one
      // SM-2 record on disk and never a second one in here.
      //   scope    'page' or 'project:<id>' — where the reader is looking from
      //   scopes   what they may look from, with counts, from the companion
      //   queue    the sitting's ORDER, memory-only exactly like the server's:
      //            a card got wrong comes back REQUEUE places later, and a
      //            reload is allowed to cost the order and nothing else
      //   last     the answer just given, which is what the verdict paints
      memory: { scope: 'page', scopes: [], counts: {}, queue: [], i: 0, last: null,
                load: 'idle', error: '', note: '', asked: 0, right: 0, focus: '' },
      // ---- the council project behind a project artifact page -----------
      // Null on every ordinary page, and on those NOTHING below changes. On a
      // page the reader's own council wrote (workspace.mjs), Page chat stops
      // being one conversation about one document and becomes that PROJECT's
      // chat archive: the chats it already has, the one this page is standing
      // in, and the way between them.
      //   project   {root, project_id, project_title, rel, path, confirmed}
      //   archive   the list, once asked for: {list, loading, err, current}
      //   picking   true while the list is showing instead of the conversation
      project: opts.project || null,
      archive: { list: null, load: 'idle', err: '', current: null, busy: '' },
      picking: false,
      // "send review": one ACT_MODES value — the one-step inline confirm (never
      // window.confirm — see del-thread), the round in flight, and whatever the
      // companion said last
      review: actIdle(),
      // "make artifact": the same one-step inline confirm, plus the two things
      // this one has to ask — what it should be, and (filed in more than one
      // project) which project it goes in. `root`/`id` are the answer to the
      // second, set by the select; empty means "the one project there is".
      artifact: actIdle({ brief: '', root: '', id: '' }),
      // "publish": the same one-step confirm again, for the one act in this
      // drawer that puts something on the public internet. The sentence says
      // where and says that plainly; the button is the whole of the act.
      publish: actIdle(),
      // "+ new chat", which every page with a page chat has and which a project
      // artifact page does NOT (its archive bar already is this control, and two
      // of them would be two answers to one question). One named mode
      // (NEWCHAT_MODES), changed only by moveNewChat.
      newchat: newChatIdle(),
      // "continue in council": no confirm (it is a copy — nothing on this page
      // changes and no bot is summoned), so an ACT_MODES value that goes
      // straight to busy, plus the link to the chat it made, kept on screen in
      // case the new tab was blocked
      council: actIdle({ url: '', reused: false, where: '' }),
      // who WE are on this companion (setAuthor); '' until the background says
      author: opts.author || '',
      // the command table the /help popup and the slash menu read (null =
      // the fallback copy); helpFrom = the composer the /help popup was asked
      // for from, which gets the focus back when it closes
      commands: null, helpFrom: '',
      focused: null,
      // a character being chosen with an input method (IME_MODES), changed
      // only by moveIme
      ime: null,
      // a page with no highlights has no Comments to open on
      tab: CAPS.highlights ? 'comments' : 'chat',
      // 'threads' = the Comments/Page-chat tabs; 'pages' = the library of every
      // annotated page, which takes over the whole body and hides the tab bar
      view: 'threads',
      // `confirm` = the url whose inline "delete page + its chat?" is showing;
      // `rowErr` = a refusal from the companion, shown under the row it is about;
      // `kind`/`tag` = the filter the list is under ('' = everything), which is
      // remembered per browser; `row` = the one row whose inline rename or tag
      // box is open, and what is typed in it (ROW_EDIT_MODES; owner only — a
      // guest never sees the affordance), changed only by moveRowEdit
      pages: { list: null, load: 'idle', err: '', confirm: null, rowErr: null,
               kind: '', tag: '', row: null, pick: 0 },
      // whether this browser is the OWNER of this companion, as the companion
      // itself says (GET /whoami, through the background). Renaming and tagging
      // are the owner's; a guest is refused and never sees the controls.
      owner: false,
      // the library conversation, which lives under the pages list: `page` is
      // the companion's record for the reserved url (null = nothing said in it
      // yet, which is a state and not an error). `line` is the one line under
      // it, { text, tone } (LINE_TONES), written only by setLine.
      library: { page: null, load: 'idle', confirm: false, line: noLine() },
      // is this tab in touch with the companion: ONE mode (config.js
      // CONN_MODES — connecting / connected / offline / reload). 'connecting'
      // until the first answer either way; 'reload' once the extension was
      // updated under this tab (see contextLost). Nothing but setConn writes it.
      conn: 'connecting',
      // the last request to the companion that ran out of time, as the line
      // the reader sees ('' = none); the next answer that arrives clears it
      timeout: '',
      bridge: '',
      // the footbar's own message: { mode, text, seq }, mode one of FOOT_NOTES,
      // changed only by setFootNote (seq tells an expiry which note it was for)
      footNote: { mode: 'idle', text: '', seq: 0 },
      // effort mirrors models ({current, options}, null until the bridge has
      // spoken); verbosity is a companion-level preference, so it is a string
      // `line`: the one line under the pickers, { text, tone } (LINE_TONES),
      // written only by setLine
      models: { current: {}, options: null, status: null, bridge: '', line: noLine(), load: 'idle',
                effort: null, verbosity: '',
                // {claude:'set'|'unset', codex:…, modes:{…}} — status, never keys
                keys: null,
                // the agent whose billing switch has been flipped to "API key"
                // with no key saved: held mid-flight until the companion says
                // whether one turned up. Never a mode — the drawer does not get
                // to invent one.
                keyPending: null },
      relaying: false,     // a POST /relay is in flight — every relay button waits
      width: W_DEFAULT,
      layout: CFG.DEFAULT_LAYOUT,   // the reader's choice, one of CFG.LAYOUT_MODES; moved only by setLayout
      pushed: null,        // the style records of the push (see pushPage) while the page is pushed; null otherwise
      host: null, shadow: null, el: {},
      mounted: false,
      // NOT `open`: Object.assign below publishes an open() METHOD on D, and a
      // boolean of the same name would clobber it the first time the drawer was
      // opened — after which d.open('comments') threw "not a function".
      opened: false,
    };
    // the observer that puts the host back when the page takes it away — one
    // per drawer, installed with the first attach (see watchDetach below)
    let detachWatch = null, detachRoot = null;
    // the gate that keeps the host invisible until drawer.css is in (mount)
    let styleGate = null;
    // Did the styling actually land, whatever the events said? drawer.css is
    // the only thing that makes the panel position:fixed.
    function stylesInForce() {
      try {
        const p = D.el && D.el.panel;
        return !!p && window.getComputedStyle(p).position === 'fixed';
      } catch (_) { return false; }
    }
    // …and the one that puts the KaTeX font link back (see repairExternals)
    let headWatch = null, headRoot = null;

    // ---- mount ----------------------------------------------------------
    // ATTACHING THE HOST, AND KEEPING IT ATTACHED.
    //
    // The host is a child of the PAGE's <html>, which means the page can take
    // it away. Most of the web never does. A site that renders its whole
    // document from a framework does it as a matter of course: Medium's React
    // hydrates <html> itself, and hydration deletes every child of the element
    // it owns that the framework did not put there. About half a second after
    // boot the drawer is simply gone from the document — while every reference
    // in this closure is still live and every method still "works". The pill
    // is positioned, the panel is opened, the comments render, all of it into
    // a tree nobody can see. No error is thrown, nothing is logged, and for
    // the life of that tab there is no pill on a selection and no panel behind
    // the toolbar icon.
    //
    // So the host is put back, in two places, because there are two ways to
    // notice. Below: "already mounted" is narrowed to "still attached", which
    // is what makes the next gesture — a selection, a click on the icon —
    // repair it. And in watchDetach(): a drawer that is ON SCREEN when the
    // page hydrates has no next gesture to wait for, so its removal is
    // observed and undone on the spot. Either way the SAME host goes back: the
    // shadow root, its listeners and the conversation in it are untouched, and
    // re-mounting would have thrown all three away.
    //
    // THE HOST IS NOT THE ONLY THING THE PAGE TAKES. The drawer also owns one
    // node outside its shadow root: the KaTeX @font-face <link> in the page's
    // <head> (@font-face inside a shadow root does not register, so it cannot
    // live with the rest of the styling — see content.js ensureMathFonts). The
    // same hydration deletes that too, and the failure is silent in a
    // different way: nothing is missing, every formula simply falls back to
    // the page's serif. It was only ever added on activate, so it never came
    // back. `onAttach` is the owner of that node being told "the page has just
    // rearranged the document — put your things back"; it is idempotent (by
    // id) and therefore safe to call on every mutation.
    const onAttach = typeof opts.onAttach === 'function' ? opts.onAttach : null;
    function repairExternals() {
      if (!onAttach) return;
      try { onAttach(); } catch { /* the drawer is not the fonts' keeper */ }
    }
    function attach(host) {
      (document.documentElement || document.body).appendChild(host);
      repairExternals();
      watchDetach(host);
    }
    // A framework hydrates once, so one re-attach is the whole story in
    // practice; the counter is there so that a page which genuinely insists on
    // removing this element wins rather than spinning against us forever.
    let reattaches = 0;
    const REATTACH_MAX = 20;
    function watchDetach(host) {
      const root = document.documentElement || document.body;
      // re-armed whenever the element being watched is not the one the host
      // now hangs from — a framework that swaps <html> wholesale would
      // otherwise leave this observing a node no longer in the document
      if (!window.MutationObserver || !root || detachRoot === root) return;
      try {
        if (detachWatch) detachWatch.disconnect();
        detachWatch = new MutationObserver(() => {
          // BEFORE the isConnected guard: a page can take the font link and
          // leave the host alone (React re-rendering <head> only), and that
          // eviction has no other witness. Cheap — a getElementById that
          // returns early on every ordinary mutation.
          repairExternals();
          if (host.isConnected || reattaches >= REATTACH_MAX) return;
          reattaches++;
          (document.documentElement || document.body).appendChild(host);
        });
        detachWatch.observe(root, { childList: true });
        detachRoot = root;
      } catch { /* the lazy repair in mount() is the load-bearing half */ }
      watchHead();
    }
    // …and <head> itself, for the same reason and one level down. Removing a
    // <link> from <head> is a mutation of HEAD's children, not of <html>'s, so
    // the observer above never sees it: a framework that re-renders only the
    // document head takes the fonts and leaves the drawer standing. One more
    // observer, armed once, doing nothing but calling an idempotent repair.
    function watchHead() {
      const head = document.head;
      if (!onAttach || !window.MutationObserver || !head || headRoot === head) return;
      try {
        if (headWatch) headWatch.disconnect();
        headWatch = new MutationObserver(repairExternals);
        headWatch.observe(head, { childList: true });
        headRoot = head;
      } catch { /* attach-time repair is the load-bearing half here too */ }
    }
    function mount() {
      if (D.mounted && D.host && D.host.isConnected) return D;
      // mounted, and taken off the page by the page: put it back as it was
      if (D.mounted && D.host) { attach(D.host); return D; }
      // WHERE THE STYLING IS COMING FROM — decided before a single node is
      // made. `none` means the extension was reloaded out from under this tab
      // and there is no url left to load anything from; the honest answer then
      // is no drawer at all, because the alternative is the drawer's whole
      // markup drawn raw across somebody's page. content.js says the line.
      const plan = cssPlan(opts);
      if (plan.mode === 'none') return D;

      const host = document.createElement('div');
      host.id = 'bfp-root';
      // the host lives in the page's tree, so its own critical geometry is
      // pinned inline-!important; everything inside is drawer.css's business
      const pin = {
        all: 'initial', position: 'fixed', top: '0', left: '0', right: '0', bottom: '0',
        width: 'auto', height: 'auto', margin: '0', padding: '0', border: '0',
        'z-index': '2147483647', 'pointer-events': 'none', display: 'block',
      };
      for (const k in pin) host.style.setProperty(k, pin[k], 'important');
      if (opts.theme) host.setAttribute('data-theme', opts.theme);

      // …and nothing is visible until the styles are confirmed. The hide runs
      // inside makeStyleGate, before the host is ever attached, so there is no
      // frame in which an unstyled drawer exists on the page.
      const gate = makeStyleGate(
        // visible-!important rather than removing the property: the host's
        // inline `all: initial` has already written a visibility of its own,
        // and so might the page — the drawer's own geometry is never left to
        // either of them (see `pin` above)
        () => host.style.setProperty('visibility', 'visible', 'important'),
        () => host.style.setProperty('visibility', 'hidden', 'important'),
        () => { if (typeof opts.onCssFail === 'function') opts.onCssFail(); });
      styleGate = gate;

      const PAGE_KEY_EVENTS = ['keydown', 'keypress', 'keyup'];
      // CLOSED: the page's own script can reach `host` but not what is inside it (host.shadowRoot is null), so it cannot read the drawer
      // or plant a button in it. The drawer keeps the root in D.shadow, on the drawer object and nowhere a page can look.
      const shadow = host.attachShadow({ mode: 'closed' });
      // KaTeX's own stylesheet goes in FIRST so drawer.css keeps the last word
      // on anything the two both style. Its @font-face rules are inert in here
      // — a shadow root does not register fonts — which is why content.js also
      // links katex-fonts.css into the page document; without that half every
      // formula draws in fallback serif. It is a <link> and stays one: math
      // arriving late is a glyph falling back, not a drawer over the page.
      if (opts.katexCssUrl) {
        const kl = document.createElement('link');
        kl.rel = 'stylesheet';
        kl.href = opts.katexCssUrl;
        shadow.appendChild(kl);
      }
      if (plan.mode === 'inline') {
        // the whole stylesheet as text, in one synchronous node: there is no
        // window between the markup and its styling at all
        const st = document.createElement('style');
        st.setAttribute('data-bfp-css', 'text');
        st.textContent = opts.cssText;
        shadow.appendChild(st);
        gate.ok();
      } else {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = plan.href;
        link.addEventListener('load', () => gate.ok(), { once: true });
        link.addEventListener('error', () => gate.fail(), { once: true });
        shadow.appendChild(link);
        // A link that fires NEITHER event still has to end somewhere: go and
        // ask for the text — and then look once more, because a stylesheet CAN
        // be in force with neither event having reached us, and a drawer left
        // invisible over a stylesheet that loaded would be this bug's mirror
        // image. `.panel` is position:fixed in drawer.css and static in the
        // absence of it, which is the whole test.
        setTimeout(() => {
          if (gate.ready) return;
          gate.fail();
          setTimeout(() => { if (!gate.ready && stylesInForce()) gate.ok(); }, CSS_WAIT_MS);
        }, CSS_WAIT_MS);
      }

      const wrap = document.createElement('div');
      wrap.innerHTML = shell();
      while (wrap.firstChild) shadow.appendChild(wrap.firstChild);

      attach(host);

      D.host = host; D.shadow = shadow; D.mounted = true;
      // KEYS TYPED IN HERE STAY IN HERE (2026-11-22). A key pressed in a
      // composer bubbles out of the shadow root with its target rewritten to
      // this host, so the page cannot tell it was typed into a text box and
      // runs its own shortcut: on YouTube, Space paused the video and "/"
      // threw the focus into the site's search box, mid-sentence. The
      // listeners inside the shadow root have all run by the time a key
      // reaches the host, and content.js's own page-wide keys listen in the
      // capture phase, before this — so stopping here costs neither.
      for (const type of PAGE_KEY_EVENTS) host.addEventListener(type, e => e.stopPropagation());
      // a bubble has a composer too, and can be up with the panel never opened
      micStatus();
      D.el = {
        panel: shadow.querySelector('.panel'),
        title: shadow.querySelector('.hdr .title'),
        site: shadow.querySelector('.hdr .site'),
        proj: shadow.querySelector('.hdr .proj'),
        conn: shadow.querySelector('.hdr .conn'),
        tabs: shadow.querySelector('.tabs'),
        cCount: shadow.querySelector('.tab[data-tab="comments"] .count'),
        comments: shadow.querySelector('.pane[data-pane="comments"]'),
        chat: shadow.querySelector('.pane[data-pane="chat"]'),
        memtab: shadow.querySelector('.tab[data-tab="memory"]'),
        mCount: shadow.querySelector('.tab[data-tab="memory"] .count'),
        memory: shadow.querySelector('.pane[data-pane="memory"]'),
        pages: shadow.querySelector('.pane[data-pane="pages"]'),
        foot: shadow.querySelector('.footbar'),
        round: shadow.querySelector('.roundbar'),
        selpill: shadow.querySelector('.selpill'),
        selbtn: shadow.querySelector('.selbtn'),
        markpick: shadow.querySelector('.markpick'),
        pop: shadow.querySelector('.popover.models'),
        exportpick: shadow.querySelector('.popover.exportpick'),
        projpick: shadow.querySelector('.popover.projpick'),
        helppop: shadow.querySelector('.popover.helppop'),
        readerpick: shadow.querySelector('.popover.readerpick'),
        madefrom: shadow.querySelector('.hdr .madefrom'),
        blyg: shadow.querySelector('.hdr .blyg'),
        filein: shadow.querySelector('.hdr .iconbtn.filein'),
        quiz: shadow.querySelector('.hdr .iconbtn.quiz'),
        pubprog: shadow.querySelector('.hdr .iconbtn.pubprog'),
        light: shadow.querySelector('.lightbox'),
        pubdlg: shadow.querySelector('.pubdlg'),
        grip: shadow.querySelector('.grip'),
        bconn: shadow.querySelector('.bconn'),
      };
      // the Comments tab is left on screen — the drawer must read the same on
      // every site — but there is nothing behind it here, so it is inert and
      // says why on hover
      if (!CAPS.highlights) {
        const ct = shadow.querySelector('.tab[data-tab="comments"]');
        if (ct) { ct.disabled = true; ct.title = NOHL; ct.setAttribute('aria-disabled', 'true'); }
      }

      applyWidth(D.width);
      wireEvents();
      paintProject();
      paintSource();
      paintFiled();
      paintQuiz();
      paintTabs();
      restoreTab();
      restorePrompts();
      restoreWidth();
      restoreLayout();
      watchLayoutKey();
      restoreExportMode();
      restoreTyping();
      restoreBubbles();
      readKey('bfp:thread-order-numbers', v => { orderMode = v === 'on' ? 'on' : 'off'; render(); });
      window.addEventListener('scroll', scheduleOrderNumbers, true);
      window.addEventListener('resize', scheduleOrderNumbers);
      restoreFilter();
      return D;
    }

    // ---- the selection pill's tools -----------------------------------------
    // On an ordinary article the pill is what it has always been: one button
    // saying "comment". On a PDF it is Adobe's pair, as two icons in one pill —
    // highlight-and-comment, and strike-through-and-suggest — because that is
    // the idiom every reader of papers already has in their hands, and because
    // a PDF is the one document that can carry both marks back out as real
    // annotations.
    //
    // Each tool wears the sign the reader already knows it by. The comment
    // button is the speech bubble the article pill has always shown, drawn as
    // a stroke instead of set as the 💬 emoji, so it takes the pill's own
    // colour and sits at the same weight as its twin. The strike button is the
    // strikethrough button out of every editor there has ever been: a letter
    // with the line drawn through it. The S is a path, not a <text> element,
    // because at 16px a glyph is at the mercy of whatever font the host page
    // happens to hand us; a path is the same S everywhere.
    //
    // Neither sign is lettered and neither needs a caption. The only colour is
    // the red of the strike itself — the same ink the mark is drawn in on the
    // page — which is what tells the pair apart at a glance.
    const COMMENT_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M5.6 11.4H4.3A2.3 2.3 0 0 1 2 9.1V4.9a2.3 2.3 0 0 1 2.3-2.3h7.4A2.3 2.3 0 0 1 14 4.9v4.2a2.3 2.3 0 0 1-2.3 2.3H8.4l-2.8 2.5Z"
        fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"></path>
    </svg>`;
    const STRIKE_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M10.9 4.6C10.9 3.4 9.6 2.7 8 2.7 6.4 2.7 5.1 3.5 5.1 4.9c0 3.1 5.8 2 5.8 5.4 0 1.6-1.3 3-2.9 3-1.6 0-2.9-.7-2.9-2"
        fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"></path>
      <path d="M2.2 8h11.6" fill="none" stroke="#c83030" stroke-width="2" stroke-linecap="round"></path>
    </svg>`;
    // ---- and a third tool, on every page ----------------------------------
    //
    // "This is interesting — make a question of it", at the moment of reading,
    // with no thread involved at all. It belongs on the pill because that is
    // where the reader's hand already is when they have just found the
    // interesting sentence, and it belongs on EVERY page because a question is
    // about an idea: nothing about it is a property of the file format, which
    // is the argument that keeps the strike tool PDF-only.
    //
    // The comment button keeps its caption on an article. The question tool is
    // an unlettered icon beside it — a second, quieter thing you may do with a
    // selection, not a second way to comment on one — and it is drawn as the
    // question mark the drawer already uses for it in the card head.
    const QUESTION_SVG = `<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      <path d="M5.6 5.6a2.4 2.4 0 1 1 3.3 2.2c-.6.3-.9.8-.9 1.5v.4"
        fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"></path>
      <circle cx="8" cy="12.4" r="1" fill="currentColor"></circle>
    </svg>`;
    const questionTool = () => (CAPS.questions === false ? ''
      : `<button class="selbtn icon qbtn" type="button" data-mark="question"
    title="Make a question of this — it comes back in the quiz" aria-label="Make a revision question from this passage">${QUESTION_SVG}</button>`);
    function selPillHtml() {
      if (!CAPS.strike) {
        return `<div class="selpill${questionTool() ? ' plus' : ''}"><button class="selbtn" type="button"
          title="Comment on this selection"><span class="glyph">💬</span>comment</button>${questionTool()}</div>`;
      }
      return `<div class="selpill twin">
  <button class="selbtn icon" type="button" data-mark="highlight"
    title="Highlight and comment — or press C to dictate a note, A to dictate to the agents" aria-label="Highlight this passage and comment on it">${COMMENT_SVG}</button>
  <button class="selbtn icon strikebtn" type="button" data-mark="strike"
    title="Strike through — suggest this comes out (or press S to strike and dictate why)" aria-label="Strike this passage through as a suggested deletion">${STRIKE_SVG}</button>
  ${questionTool()}
</div>`;
    }

    // The chooser that opens where two markings lie on top of one another.
    // Empty until a click fills it; it lives beside the selection pill because
    // it is the same kind of thing — a small page-side popover in the drawer's
    // register, put where the reader's finger is.
    function markPickHtml() {
      return `<div class="markpick" role="menu" aria-label="What is marked here"></div>`;
    }

    function shell() {
      return `
${selPillHtml()}
${markPickHtml()}
<aside class="panel" role="complementary" aria-label="Botference Discuss">
  <div class="grip" title="Drag to resize · double-click to reset" role="separator" aria-orientation="vertical"></div>
  <div class="hdr">
    <div class="title">—</div>
    <div class="meta"><span class="site"></span><span class="proj" hidden></span><span class="madefrom" hidden></span><span class="blyg" hidden></span><span class="conn" title="companion connection"><span class="dot"></span><span class="ctext">connecting…</span></span></div>
    <div class="acts">
      <button class="iconbtn pages" data-act="pages" type="button" title="All annotated pages" aria-label="All annotated pages" aria-pressed="false">${PAGES_SVG}</button>
      <button class="iconbtn filein" data-act="filein" type="button" title="File in a council project" aria-label="File in a council project" hidden>${FILEIN_SVG}</button>
      <!-- the question vault, which lives in the reading room and not here: the
           reader reviews on a phone, away from the Mac this extension is on.
           So the button is a DOOR, and the only thing it says is how many are
           waiting behind it. -->
      <button class="iconbtn quiz" data-act="quiz" type="button" title="Quiz — questions you asked to be reminded of" aria-label="Open the quiz" hidden>?<span class="qdue" hidden></span></button>
      <!-- Hub: the reader's console for blygs, a page of the companion's own -->
      <button class="iconbtn following" data-act="following" type="button" title="Hub — your blygs, mentions and background" aria-label="Open the Hub"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M3 3.5a9.5 9.5 0 0 1 9.5 9.5M3 7.5a5.5 5.5 0 0 1 5.5 5.5"/><circle cx="3.8" cy="12.2" r="1" fill="currentColor" stroke="none"/></svg></button>
      <!-- a publish running in the background: a small mark that opens its plain steps (no modal until pressed) -->
      <button class="iconbtn pubprog" data-act="pub-progress" type="button" title="Publishing in the background: show the steps" aria-label="Publishing in the background: show the steps" hidden><span class="pubprogdot" aria-hidden="true"></span></button>
      <button class="iconbtn" data-act="models" type="button" title="Models" aria-label="Models">⚙</button>
      <button class="iconbtn obsidian" data-act="export" type="button" title="Export to Obsidian" aria-label="Export to Obsidian">${OBSIDIAN_SVG}</button>
      <button class="iconbtn" data-act="close" type="button" title="Close (Esc)">✕</button>
    </div>
  </div>
  <div class="popover models" role="dialog" aria-label="Models" hidden></div>
  <div class="popover exportpick" role="menu" aria-label="Export to Obsidian" hidden></div>
  <div class="popover projpick" role="menu" aria-label="File in a council project" hidden></div>
  <div class="popover helppop" role="dialog" aria-label="Commands" hidden></div>
  <div class="popover readerpick" role="dialog" aria-label="Where you read blygs" hidden></div>
  <nav class="tabs">
    <button class="tab on" data-tab="comments" type="button">Comments<span class="count">0</span></button>
    <button class="tab" data-tab="chat" type="button">Page chat</button>
    <!-- what this page put in the reader's memory, and the place to revise it
         without leaving the page it came from. Owner-only, like the vault. -->
    <button class="tab memtab" data-tab="memory" type="button" hidden>Memorize<span class="count" hidden>0</span></button>
  </nav>
  <div class="pane" data-pane="comments"></div>
  <div class="pane" data-pane="chat" hidden></div>
  <div class="pane memory" data-pane="memory" hidden></div>
  <div class="pane pages" data-pane="pages" hidden></div>
  <!-- the review round as one visible thing, above the per-turn footbar: the
       footbar reports the TURN in flight, this reports the round the reader
       started, which outlives every turn in it -->
  <div class="roundbar" role="status" aria-live="polite" hidden></div>
  <div class="footbar"></div>
</aside>
<div class="lightbox" role="dialog" aria-label="figure" aria-modal="true" hidden></div>
<div class="pubdlg" role="dialog" aria-label="Publish as blyg" aria-modal="true" hidden></div>
${bubbleShellHtml()}`;
    }

    // ---- the bubble, and the line that joins it to its highlight ----------
    // Two nodes, both siblings of the panel and both outside it, because
    // neither belongs to the drawer's column: they are the drawer's page-side
    // half, like the selection pill and the overlap chooser above.
    //
    // The connector overlay is drawn FIRST so it sits under every bubble in
    // paint order, and it never takes a click — a line is not a control.
    //
    // ONE overlay, not one per bubble: it is a full-viewport sheet and twelve
    // of them stacked would be twelve sheets over somebody's article. Each
    // open bubble gets a <g data-thread> inside it, carrying that thread's own
    // ink. The bubbles themselves are made on demand (makeBubbleEl) and are
    // not in the shell at all — there is no such thing as "the" bubble.
    function bubbleShellHtml() {
      return `
<svg class="bconn" aria-hidden="true" hidden></svg>`;
    }

    // ---- one key in extension storage, read and written ------------------
    //
    // Five preferences live this way — the tab, the width, the export mode, the
    // typing mode and the archive filter — and each of them had grown its own
    // try/catch get/set pair. Ten identical shells, and the code said so three
    // times over ("the same one-key idiom"). Two helpers now.
    //
    // The try/catch is load-bearing and is the reason these are not one-liners
    // at the call sites: the HARNESS runs this file with no `chrome` at all, so
    // every read must fall through to the caller's own default and every write
    // must be a no-op. A preference that cannot be stored is a preference that
    // stays at its default for the session, which is the right failure.
    function readKey(key, fn) {
      try { chrome.storage.local.get(key, r => fn(r && r[key])); }
      catch { /* no storage (harness fallback) — the caller's default stands */ }
    }
    function writeKey(key, val) {
      try { chrome.storage.local.set({ [key]: val }); } catch { /* ignore */ }
    }

    // ---- tab memory (per hostname) --------------------------------------
    // ---- the post's prompts (blyg-note.mjs PROMPT_MODES): "Show my prompts with this post", remembered ---------------------
    const PROMPT_CHOICES = ['locked', 'shown'];
    function restorePrompts() {
      readKey('blygPrompts', v => { if (PROMPT_CHOICES.indexOf(v) !== -1) D.pub.promptsLast = v; });
    }
    // THE RULE: prompts go out `shown` only when the owner saw a ticked box in THIS publish box for THIS post. The post a press would
    // change: this thread's published post (a new version: `own`), the earlier post it would be added to (`earlier`), or none (a
    // brand-new post). The box starts from that post's own choice as its NOTE says (the companion reads it), and from the remembered
    // choice only for a brand-new post; with no box drawn, nothing is sent ('') and the run keeps the post's own value (new: locked).
    // WHICH POST a press changes, one of PUB_PROMPT_POSTS (decided here, from the box's own state, never kept in a second field):
    //   new       a brand-new post: the box starts from the remembered choice, and a tick is remembered
    //   existing  a new version of this thread's post, or an earlier post it is added to: the box starts from that post's own choice as
    //             its note says, LOCKED when that could not be read (the companion did not answer, or the note was not found); a tick
    //             there is never remembered
    const PUB_PROMPT_POSTS = ['new', 'existing'];
    const pubPromptsPost = () => (D.pub.edit || (D.pub.join === 'add' && D.pub.earlier) ? 'existing' : 'new');
    // the existing post's facts as the companion read them (null: unknown, or a brand-new post)
    const pubPromptsTarget = () => (D.pub.edit ? D.pub.own : D.pub.join === 'add' && D.pub.earlier ? D.pub.earlier : null);
    function pubPromptsReset() {
      if (pubPromptsPost() === 'new') { D.pub.prompts = D.pub.promptsLast; return; }
      const target = pubPromptsTarget();
      D.pub.prompts = target && PROMPT_CHOICES.indexOf(target.prompts) !== -1 ? target.prompts : 'locked';
    }
    // the one function that changes the box's choice (remembered as the owner's last only for a brand-new post)
    function pubPrompts(to) {
      if (PROMPT_CHOICES.indexOf(to) === -1) throw new Error('prompts: no such choice ' + to);
      D.pub.prompts = to;
      if (pubPromptsPost() === 'new') { D.pub.promptsLast = to; writeKey('blygPrompts', to); }
    }
    // a thread holding an agent's passage (the box offers the choice only then)
    const PUB_AGENT_MODES = ['filled-by-agent', 'edited-by-reader', 'adopted-by-reader', 'pasted-by-reader'];
    const pubHasAgentText = t => !!t && (t.msgs || []).some(m => m && Array.isArray(m.gaps) && m.gaps.some(g => g && PUB_AGENT_MODES.indexOf(g.mode) !== -1));
    // is the choice offered? When the post that will result holds an agent's passage: this thread, the threads above (a press of "this
    // and the ones above"), or the post it changes, as the companion read it from the note
    function pubPromptsOffered() {
      if (D.pub.view !== 'choosing' && D.pub.view !== 'starting') return false;
      const t = ((D.page && D.page.threads) || []).find(x => x && x.id === D.pub.thread);
      const target = pubPromptsTarget();
      return pubHasAgentText(t) || !!(target && target.agent_text) || pubAbove(D.pub.thread, D.pub.shown).some(pubHasAgentText);
    }
    function pubPromptsHtml() {
      if (!pubPromptsOffered()) return '';
      return `<label class="pubprompts"><input type="checkbox" data-act="pub-prompts"${D.pub.prompts === 'shown' ? ' checked' : ''}> Show my prompts with this post</label>`
        + '<p class="pubquiet">Prompts become public on your site.</p>';
    }

    function restoreTab() {
      // per-site memory is overridden, not consulted, where Comments is dead
      if (!CAPS.highlights) return;
      const hn = opts.hostname || 'default';
      readKey(TAB_KEY, m => {
        const at = (m || {})[hn];
        if (at === 'chat' || at === 'comments') { D.tab = at; paintTabs(); }
      });
    }
    function rememberTab() {
      if (!CAPS.highlights) return;   // never write a forced choice back
      const hn = opts.hostname || 'default';
      // read-modify-write: this one key holds EVERY hostname's choice, so a
      // blind set would forget every other site the reader has been on
      readKey(TAB_KEY, m => writeKey(TAB_KEY, { ...(m || {}), [hn]: D.tab }));
    }

    // ---- width + how the drawer sits against the page --------------------
    // Two layouts, ONE list (config.js LAYOUT_MODES: overlay | push), the choice in ONE field (D.layout), changed only by setLayout.
    // What a page actually gets is CFG.layoutFor(D.layout, env): push falls back to overlay on the extension's PDF viewer page, in a
    // frame, and in a window narrower than the drawer + PUSH_PAGE_MIN. That is the only place the fallback is decided.
    //
    // PUSH, and what it does:
    //   1. <html> gets margin-right = the drawer's width (inline, !important), so the page's normal content reflows beside the drawer.
    //   2. position:fixed elements do not follow a margin (they hang from the viewport), so a pass finds the ones whose box reaches
    //      under the drawer and moves each by the drawer's width: a bar that spans the window is narrowed, anything else is moved
    //      left (by `right`, or by `left` where `right` does not move it; each is MEASURED, and undone if it did not work).
    //      Sticky elements are in the page's flow and already follow the margin, so they are left alone.
    //      A MutationObserver (nodes added, class changes) and the window's resize run the pass again for what appears later.
    //   3. Everything written is recorded per element (STYLE RECORDS below) and put back exactly on close, on pagehide, when the
    //      choice becomes overlay, and when the extension is lost (contextLost).
    // KNOWN LIMITS: a page that is sized in `vw` units, or that picks its layout with a media query, still sees the full window
    // width (only a real browser side panel changes the viewport); a fixed element inside a transformed ancestor is not found by
    // its viewport position; a page that rewrites an element's inline style at every frame can undo a move.
    const rootEl = () => (typeof document !== 'undefined' && document.documentElement) || null;
    const pushEnv = () => ({
      protocol: (typeof location !== 'undefined' && location.protocol) || '',
      framed: (() => { try { return window.top !== window; } catch (_) { return true; } })(),
      innerWidth: typeof window !== 'undefined' ? window.innerWidth : 0,
      width: D.width,
    });
    const layoutNow = () => CFG.layoutFor(D.layout, pushEnv());
    function setLayout(next) {
      D.layout = CFG.layoutMove(D.layout, next);
      if (D.opened) pushPage(true, false);
      return D.layout;
    }
    function restoreLayout() { readKey(CFG.KEYS.layout, v => { setLayout(CFG.layoutOf(v)); }); }
    function watchLayoutKey() {
      try {
        chrome.storage.onChanged.addListener((ch, area) => {
          if (area === 'local' && ch[CFG.KEYS.layout]) setLayout(CFG.layoutOf(ch[CFG.KEYS.layout].newValue));
        });
      } catch { /* no storage (harness): the field stands */ }
    }

    // STYLE RECORDS. A record keeps what an element's inline style was before the push touched it, and the attribute text right
    // after the push's last write. Undo: if the attribute is still exactly what the push left, the original text goes back
    // byte for byte (or the attribute is removed if there was none); if the page edited it meanwhile, only the properties the push
    // wrote go back, one by one, and nothing the page wrote is lost.
    const newRecord = () => ({ orig: null, ours: null, props: new Map(), touched: false });
    function styleSet(el, rec, name, value) {   // value null: this property goes back to what it was
      if (!rec.touched) { rec.orig = el.getAttribute('style'); rec.touched = true; }
      if (!rec.props.has(name)) {
        if (value === null) return;
        rec.props.set(name, { value: el.style.getPropertyValue(name), priority: el.style.getPropertyPriority(name) });
      }
      if (value === null) putBack(el, rec.props.get(name), name); else el.style.setProperty(name, value, 'important');
      rec.ours = el.getAttribute('style');
    }
    function putBack(el, was, name) {
      if (was.value) el.style.setProperty(name, was.value, was.priority); else el.style.removeProperty(name);
    }
    function styleUndo(el, rec) {
      if (!rec.touched) return;
      if (el.getAttribute('style') === rec.ours) {
        if (rec.orig === null) el.removeAttribute('style'); else el.setAttribute('style', rec.orig);
      } else {
        for (const [name, was] of rec.props) putBack(el, was, name);
        if (rec.orig === null && el.getAttribute('style') === '') el.removeAttribute('style');
      }
      rec.touched = false; rec.props.clear();
    }

    const isOurs = el => !!el && (el === D.host || (el.id && /^bfp/i.test(el.id)) || (el.hasAttribute && el.hasAttribute('data-bfp-ui')));
    const viewW = () => { const r = rootEl(); return (r && r.clientWidth) || window.innerWidth || 0; };
    const num = v => { const n = parseFloat(v); return Number.isFinite(n) ? n : NaN; };
    const FIXED_SCAN_MAX = 30000;

    // Move ONE fixed element out from under the drawer (or narrow it), measuring the result; true if it ended up clear.
    function clearDrawer(el, W) {
      let cs, r;
      try { cs = getComputedStyle(el); } catch (_) { return false; }
      if (cs.position !== 'fixed' || cs.display === 'none') return false;
      try { r = el.getBoundingClientRect(); } catch (_) { return false; }
      const vw = viewW(), edge = vw - W;
      if (!(r.width > 0 && r.height > 0) || r.right <= edge + 0.5 || r.left >= vw - 0.5) return false;   // clear already, or parked off-screen
      const rec = newRecord();
      const bail = () => { styleUndo(el, rec); return false; };
      const clear = () => { try { return el.getBoundingClientRect().right <= edge + 1; } catch (_) { return false; } };
      if (r.left <= 1 && r.width >= vw * 0.9) {                       // a bar across the window: narrowed, not shifted
        const w = num(cs.width);
        if (!(w > W)) return false;
        styleSet(el, rec, 'width', (w - W) + 'px');
        if (!clear()) return bail();
      } else {
        const right = num(cs.right), left = num(cs.left);
        let done = false;
        if (Number.isFinite(right)) {
          styleSet(el, rec, 'right', (right + W) + 'px');
          done = Math.abs(el.getBoundingClientRect().left - (r.left - W)) < 1;
          if (!done) styleSet(el, rec, 'right', null);
        }
        if (!done && Number.isFinite(left)) {
          styleSet(el, rec, 'left', (left - W) + 'px');
          done = Math.abs(el.getBoundingClientRect().left - (r.left - W)) < 1;
        }
        if (!done) return bail();
      }
      D.pushed.moved.set(el, rec);
      return true;
    }
    function scanFixed(from, W) {
      const walk = (document.createTreeWalker && document.createTreeWalker(from, 1 /* SHOW_ELEMENT */)) || null;
      if (!walk) return;
      let n = 0, node = from.nodeType === 1 ? from : walk.nextNode();
      for (; node && n < FIXED_SCAN_MAX; node = walk.nextNode(), n++) {
        if (node === D.host || isOurs(node)) continue;
        if (node.localName === 'head' || node.localName === 'script' || node.localName === 'style') continue;
        if (!D.pushed.moved.has(node)) clearDrawer(node, W);
      }
    }
    function releaseFixed() {
      if (!D.pushed) return;
      for (const [el, rec] of D.pushed.moved) styleUndo(el, rec);
      D.pushed.moved.clear();
    }
    function fixedPass() {
      if (!D.pushed) return;
      clearTimeout(D.pushed.passTimer);
      releaseFixed();
      D.pushed.passWidth = D.width;
      const root = rootEl();
      if (root) scanFixed(root, D.width);
    }
    // re-look at nodes the page added or reclassed since: each is undone first (it may have stopped being fixed), then judged again
    function rescan(nodes) {
      if (!D.pushed) return;
      for (const el of nodes) {
        if (!el || el.nodeType !== 1 || !el.isConnected) continue;
        const rec = D.pushed.moved.get(el);
        if (rec) { styleUndo(el, rec); D.pushed.moved.delete(el); }
        scanFixed(el, D.width);
      }
    }
    function watchFixed() {
      if (!D.pushed || D.pushed.watch || !window.MutationObserver) return;
      const queue = new Set();
      let timer = 0;
      D.pushed.watch = new MutationObserver(list => {
        for (const m of list) {
          if (m.type === 'attributes') { if (m.target !== rootEl() && !isOurs(m.target)) queue.add(m.target); }
          else for (const n of m.addedNodes) if (n.nodeType === 1 && !isOurs(n)) queue.add(n);
        }
        if (!queue.size || timer) return;
        timer = setTimeout(() => { timer = 0; const batch = [...queue]; queue.clear(); rescan(batch); }, 80);
      });
      try { D.pushed.watch.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden'] }); }
      catch (_) { D.pushed.watch = null; }
    }

    function pushPage(on, animate) {
      const html = rootEl();
      if (!html) return;
      try {
        if (on && layoutNow() === 'push') {
          if (!D.pushed) D.pushed = { root: newRecord(), moved: new Map(), watch: null, passWidth: 0, passTimer: 0 };
          styleSet(html, D.pushed.root, 'transition', animate === false ? null : 'margin-right .22s cubic-bezier(.32,.72,0,1)');
          styleSet(html, D.pushed.root, 'margin-right', D.width + 'px');
          if (D.pushed.passWidth !== D.width) {
            // a drag changes the width at every mouse move: the fixed elements follow when it settles
            if (animate === false) { clearTimeout(D.pushed.passTimer); D.pushed.passTimer = setTimeout(fixedPass, 80); }
            else fixedPass();
          }
          watchFixed();
        } else if (D.pushed) {
          const p = D.pushed;
          D.pushed = null;
          clearTimeout(p.passTimer);
          if (p.watch) { try { p.watch.disconnect(); } catch (_) { /* gone */ } }
          for (const [el, rec] of p.moved) styleUndo(el, rec);
          styleUndo(html, p.root);
        }
      } catch { /* a page that refuses inline styles: overlay, as before */ }
    }

    function applyWidth(w, animate) {
      D.width = clampWidth(w);
      if (D.el.panel) D.el.panel.style.width = D.width + 'px';
      if (D.opened) pushPage(true, animate);
      return D.width;
    }

    function restoreWidth() {
      readKey(WIDTH_KEY, v => { const w = Number(v); if (w) applyWidth(w); });
    }
    function rememberWidth() { writeKey(WIDTH_KEY, D.width); }

    // ---- which export, remembered ---------------------------------------
    // The same one-key-in-extension-storage idiom as the tab and the width:
    // a preference this small has no business being a settings screen, and a
    // reader who exports comments-only once almost always means it next time.
    function restoreExportMode() { readKey(EXPORT_KEY, v => setExportMode(v)); }
    function rememberExportMode() { writeKey(EXPORT_KEY, D.exportMode); }

    // ---- how answers land, remembered -----------------------------------
    // Same one key again. Default 'type': the paced reveal is what the drawer
    // does now, and 'instant' is the way back for a reader who wants the text
    // the moment the wire has it.
    function restoreTyping() { readKey(TYPING_KEY, v => setTyping(v, true)); }
    function setTyping(mode, quiet) {
      const want = mode === 'instant' ? 'instant' : 'type';
      if (want === D.typeMode) return;
      D.typeMode = want;
      // Whatever is mid-answer catches up rather than rewinding or freezing:
      // switching to instant shows everything received, switching to typing
      // starts pacing from where the reader's eye already is.
      for (const k of Object.keys(D.streams)) {
        const s = D.streams[k];
        if (want === 'instant') { s.shown = s.text.length; paintStream(k); }
        else if (s.shown == null) s.shown = s.text.length;
      }
      if (want === 'instant') stopTyping(); else startTyping();
      if (!quiet) { rememberTyping(); syncTyping(); }
    }
    function rememberTyping() { writeKey(TYPING_KEY, D.typeMode); }

    // ---- where a comment is read, remembered ----------------------------
    // The same one key again, and the same shape as the typing switch it sits
    // beside: two positions, one of them on, per browser rather than per site.
    // 'panel' is the default and is exactly today's behaviour — a click on a
    // highlight opens the drawer — so a reader who never finds this switch
    // never notices the feature exists.
    function restoreBubbles() { readKey(BUBBLE_KEY, v => setBubbles(v, true)); }
    function setBubbles(mode, quiet) {
      const want = mode === 'bubbles' ? 'bubbles' : 'panel';
      if (want === D.bubbles) return;
      D.bubbles = want;
      // turning the switch back to 'panel' must take any bubble down with it,
      // or the reader is left holding a thing the setting says cannot exist
      if (want === 'panel') hideAllBubbles();
      if (!quiet) { rememberBubbles(); syncBubbles(); }
    }
    function rememberBubbles() { writeKey(BUBBLE_KEY, D.bubbles); }
    const bubblesOn = () => D.bubbles === 'bubbles';

    // ---- which slice of the archive, remembered -------------------------
    // Same idiom again, one key: {kind, tag}. Restored before the list is ever
    // drawn, so the view opens where it was left rather than opening on
    // everything and jumping.
    function restoreFilter() {
      readKey(FILTER_KEY, f => {
        if (!f || typeof f !== 'object') return;
        D.pages.kind = KIND_NAME[f.kind] ? f.kind : '';
        D.pages.tag = typeof f.tag === 'string' ? f.tag.slice(0, TAG_MAX) : '';
        if (D.view === 'pages') renderPages();
      });
    }
    function rememberFilter() {
      writeKey(FILTER_KEY, { kind: D.pages.kind, tag: D.pages.tag });
    }

    // Drag from the left edge. Width is measured off the viewport's right edge
    // rather than accumulated from a delta, so a fast drag that outruns the
    // mousemove stream can never drift.
    function beginDrag(ev) {
      ev.preventDefault();
      D.el.panel.classList.add('dragging');
      const move = e => {
        const x = e.touches ? e.touches[0].clientX : e.clientX;
        applyWidth(window.innerWidth - x, false);
      };
      const up = () => {
        window.removeEventListener('mousemove', move, true);
        window.removeEventListener('mouseup', up, true);
        D.el.panel.classList.remove('dragging');
        if (D.opened) pushPage(true, false);
        rememberWidth();
      };
      window.addEventListener('mousemove', move, true);
      window.addEventListener('mouseup', up, true);
    }

    function onWinResize() {
      // halving the window must not leave the drawer owning most of it
      const w = clampWidth(D.width);
      if (D.pushed) D.pushed.passWidth = 0;   // the window moved every fixed box: look again
      if (w !== D.width) applyWidth(w, false);
      else if (D.opened) pushPage(true, false);
    }

    // ---- rendering ------------------------------------------------------
    function threadAuthor(t) {
      const m = (t.msgs || [])[0];
      return (m && m.author) || 'you';
    }

    // ---- a summoned build agent's card -----------------------------------
    const cap = w => (w ? w.charAt(0).toUpperCase() + w.slice(1) : '');
    // the agent's live text, if it is streaming right now: keyed by the card's
    // id, because the stream's own id is the adapter run's and not the card's
    function agentStreamKey(target, id) {
      for (const k of Object.keys(D.streams)) {
        const s = D.streams[k];
        if (s.target === target && s.agent && s.agent.id === id) return k;
      }
      return '';
    }
    function agentCardHtml(target, r) {
      const a = r.agent || {};
      const status = String(a.status || 'working');
      const live = status === 'working' ? agentStreamKey(target, a.id) : '';
      // two rows, so the line never wraps mid-phrase at panel width: who and
      // which model with the time, then who summoned it and how it went
      const head = `<span class="who agent-head">` +
        `<span class="arrow" aria-hidden="true">↳</span>` +
        `<span class="author">agent</span>` +
        (a.label ? `<span class="sep">·</span><span class="alabel">${esc(a.label)}</span>` : '') +
        `<span class="when">${esc(when(r.ts))}</span></span>` +
        `<span class="agent-sub">` +
        (a.summoned_by ? `<span class="aby">summoned by ${esc(cap(a.summoned_by))}</span><span class="sep">·</span>` : '') +
        `<span class="astatus ${esc(status)}"${status === 'working' && Number(a.started_at) > 0 ? ` data-started="${esc(String(a.started_at))}"` : ''}>${status === 'working' ? '<span class="spin">◐</span> ' : ''}${esc(agentStatus(a))}</span></span>`;
      const brief = a.brief
        ? `<div class="abrief" title="${esc(String(a.brief))}"><span class="abrief-k">brief:</span> ${esc(String(a.brief))}</div>` : '';
      // the report, or — while it works — its live text typed into the card
      // (paintStream finds the <pre> by the card's data-stream, exactly as it
      // does a bot's own block), or the controller's one-line "is building…"
      const body = live
        ? `<pre class="stream-text">${esc(streamBody(D.streams[live]))}</pre>`
        : String(r.text || '').trim()
          ? `<div class="ctext md" data-md="${esc(mdSlot(stripMore(String(r.text))))}"></div>` : '';
      const ckey = target + '|' + r.ts;
      const cp = D.copied && D.copied.key === ckey ? D.copied : null;
      const acts = `<div class="acts">` +
        `<button class="rebtn${cp && cp.ok ? ' done' : ''}" data-act="copy" data-copykey="${esc(ckey)}"` +
        ` title="${esc(cp ? (cp.ok ? 'copied' : COPY_FAIL) : COPY_TIP)}" aria-label="copy this report">${cp ? (cp.ok ? '✓' : '✕') : COPY_GLYPH}</button>` +
        `<button class="rebtn" data-act="del-msg" data-target="${esc(target)}" data-ts="${esc(r.ts)}" title="delete this card" aria-label="delete">✕</button>` +
        `</div>`;
      return `<div class="reply bot agent ${esc(status)}${live ? ' streaming' : ''}" data-ts="${esc(r.ts)}" data-author="agent"${
        live ? ` data-stream="${esc(live)}"` : ''} style="--author:var(--agent)">${head}${brief}${body}${acts}</div>`;
    }
    // Everything filed under one message: its agent's tool rows first (folded,
    // like a bot's own), then the cards, in the order they were filed.
    function kidsHtml(target, list) {
      if (!list || !list.length) return '';
      const out = [];
      const tools = list.filter(x => x.kind === 'tools');
      if (tools.length) out.push(toolsHtml(target, tools));
      for (const m of list) if (m.kind !== 'tools') out.push(agentCardHtml(target, m));
      return `<div class="kids">${out.join('')}</div>`;
    }

    // A message's own controls: ⧉ copy, ✎ edit, ✕ delete. Shared by the
    // panel's card (replyHtml) and the bubble's (bubbleCardHtml), so the two
    // places a message is drawn offer the same buttons wired to the same
    // handlers — an edit made in a bubble is the panel's edit, re-sent the
    // same way. `canDel` is the caller's: the panel lets anything be pruned,
    // the bubble only the reader's own.
    function msgActsHtml(target, r, mine, canDel) {
      const ckey = target + '|' + r.ts;
      const cp = D.copied && D.copied.key === ckey ? D.copied : null;
      const own = !!r.restored;
      return `<div class="acts">` +
        `<button class="rebtn${cp && cp.ok ? ' done' : ''}" data-act="copy" data-copykey="${esc(ckey)}"` +
        ` title="${esc(cp ? (cp.ok ? 'copied' : COPY_FAIL) : COPY_TIP)}"` +
        ` aria-label="copy this message">${cp ? (cp.ok ? '✓' : '✕') : COPY_GLYPH}</button>` +
        (mine && !own ? `<button class="rebtn" data-act="edit" data-target="${esc(target)}" data-ts="${esc(r.ts)}" title="edit this message" aria-label="edit">✎</button>` : '') +
        (canDel && !own ? `<button class="rebtn" data-act="del-msg" data-target="${esc(target)}" data-ts="${esc(r.ts)}" title="delete this message" aria-label="delete">✕</button>` : '') +
        (mine && !own ? pubUptoBtn(target, r) : '') +
        `</div>`;
    }

    // ---- agent blocks inside the reader's own message ------------------------
    // A gap the reader asked for with `/tk` is drawn where they typed it: a
    // small block, set apart from their words, with the marks the published box
    // carries (a robot; a robot and the site's "A" once the reader edited or
    // accepted it) and no name on it (the agent's name is only in the marks'
    // tooltip and accessible name), what it wrote (or that it is writing, or
    // why it could not), and the reader's instruction underneath in small
    // grey type. Its modes are the companion's (tkgaps.GAP_MODES); the
    // buttons are the moves that mode allows: fill again, edit by hand, "mine"
    // (the reader accepts the text as it stands; it still publishes marked as
    // written with an AI), remove.
    // Which block is being edited by hand is ONE field, D.gapEdit (a key, or
    // null), changed only by setGapEdit.
    const ROBOT_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">'
      + '<rect x="3" y="5" width="10" height="8" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/>'
      + '<circle cx="6.3" cy="9" r="1" fill="currentColor"/><circle cx="9.7" cy="9" r="1" fill="currentColor"/>'
      + '<path d="M8 5V2.6M6.6 2.4h2.8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    // the same marks the owner's site puts on a published agent's box: a robot (an AI model wrote it), and the robot with the site's
    // own "A" (the author edited or adopted it). No names: the accessible name says who wrote it in words.
    const BOX_NAMES = Object.freeze({ ai: 'Written by an AI model', 'ai-and-author': 'Written by an AI model and edited by the author' });
    const boxMarksHtml = (by, who) => {
      const k = by === 'ai-and-author' ? 'ai-and-author' : 'ai';
      const name = BOX_NAMES[k] + (who ? ` (${who})` : '');
      return `<span class="pubagentmarks" role="img" aria-label="${esc(name)}" title="${esc(name)}">${ROBOT_SVG}${k === 'ai-and-author' ? '<span class="pubagentA" aria-hidden="true">A</span>' : ''}</span>`;
    };
    // an agent's passage that holds the site's own bracket marks cannot be published until it is edited (blyg-note AGENT_TK_SAY)
    const GAP_TK_MARK = /\[\/?tk\]/i;
    const AGENT_GAP_TEXT_MODES = Object.freeze(['filled-by-agent', 'edited-by-reader', 'adopted-by-reader', 'pasted-by-reader']);
    const TK_BLOCK_HINTS = Object.freeze(['unseen', 'said']);
    const TK_BLOCK_HINT_MOVES = Object.freeze({ unseen: Object.freeze(['said']), said: Object.freeze([]) });
    function tkHintMove(to) {
      if (TK_BLOCK_HINTS.indexOf(to) === -1 || TK_BLOCK_HINT_MOVES[D.tkBlockHint].indexOf(to) === -1) return false;
      D.tkBlockHint = to;
      return true;
    }
    const TK_BLOCK_HINT_SAY = 'An inline /tk passage will stand as its own block when published: your words before it, the passage, then your words after it.';
    const GAP_ACTS = Object.freeze({
      pending: [],
      'filled-by-agent': ['refill', 'edit', 'adopt', 'remove'],
      'edited-by-reader': ['refill', 'edit', 'adopt', 'remove'],
      // text you pasted from an agent's tool (/tkimpyrt-…), and agent text you made yours: still the agent's words in a post
      'pasted-by-reader': ['remove'],
      'adopted-by-reader': ['remove'],
      failed: ['refill', 'remove'],
    });
    const GAP_ACT_WORDS = { refill: 'fill again', edit: 'edit', adopt: 'mine', remove: 'remove' };
    const GAP_ACT_TIPS = { refill: 'ask the agent to write it again', edit: 'change the words by hand (still shown as the agent\'s draft)',
      adopt: 'accept this text as it stands: it still publishes marked as written with an AI', remove: 'take this passage out' };
    const gapKeyOf = (target, r, g) => target + '|' + r.ts + '|' + g.id;
    // A PLOT IN A PASSAGE (tk-figures.mjs): the passage embeds it as a standalone <iframe> of the site's own /assets/plots/ file. The panel
    // sits in a page of someone else's, so it never frames the site's file or runs the agent's script as itself. It asks the companion for
    // the one plot page (owner only, path and content checked there: tk-figure-serve.mjs), and draws it in THE EXTENSION'S OWN SANDBOXED
    // PAGE (figure.html: manifest "sandbox", an opaque origin, no cookies, no storage, no network) in an iframe with sandbox="allow-scripts"
    // and no same-origin. If the host page's own policy will not frame an extension page, the passage says so and links to the same page
    // served by the companion (which carries its own sandbox header). Anything else that looks like HTML stays text, as every message does.
    const FIG_LINE = /^[ \t]*<iframe\s[^\n]*?src="\/(assets\/plots\/[A-Za-z0-9._\/-]+)"[^\n]*<\/iframe>[ \t]*$/gim;
    const FIG_READY_MS = 3000;
    // ONE figure's view, one named list, one field, one function that moves it (figMove) and refuses an illegal move:
    //   loading  the page is being fetched from the companion
    //   framing  the frame is in the panel and has not said it is alive
    //   frame    the frame answered: the plot is drawn in it
    //   link     the host page would not frame it: a link opens the same page in a tab
    //   failed   the companion has no such figure (not made here, not yet on this machine) or refused it: its own words
    const FIG_VIEWS = ['loading', 'framing', 'frame', 'link', 'failed'];
    const FIG_MOVES = { loading: ['framing', 'link', 'failed'], framing: ['framing', 'frame', 'link'], frame: ['framing'], link: [], failed: [] };
    function figMove(f, to) {
      if (FIG_VIEWS.indexOf(to) === -1 || FIG_MOVES[f.view].indexOf(to) === -1) throw new Error('figure: cannot go from ' + f.view + ' to ' + to);
      f.view = to;
    }
    const figs = new Map();   // the plot's path → { view, html, url, error, timer, win }
    // A PICTURE IN A PASSAGE: a line that is only ![alt](/assets/imgs/<essay>/<file>.svg|png|jpg|webp). The companion serves it (GET /figure, owner only, the
    // limits of tk-figures); the extension's background fetches it and hands it on as a data: address; it is shown only as an <img> (an svg that way cannot run
    // anything, and is never put into the page). An address outside /assets/imgs/, or one the companion refuses, shows the alt text and "(picture not available)".
    const PIC_LINE = /^[ \t]*!\[([^\]\n]{0,500})\]\(([^)\s]{1,2000})(?:[ \t]+"[^"\n]{0,500}")?\)[ \t]*$/gim;
    const PIC_SRC = /^\/(assets\/imgs\/[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._-]{0,79}\.(?:svg|png|jpg|webp))$/i;
    // ONE picture's view, one named list, one field, one function that moves it (picMove) and refuses an illegal move:
    //   loading  the picture is being fetched from the companion;  shown  it came;  failed  it is not shown (its words: pic.error)
    const PIC_VIEWS = ['loading', 'shown', 'failed'];
    const PIC_MOVES = { loading: ['shown', 'failed'], shown: [], failed: [] };
    function picMove(p, to) {
      if (PIC_VIEWS.indexOf(to) === -1 || PIC_MOVES[p.view].indexOf(to) === -1) throw new Error('picture: cannot go from ' + p.view + ' to ' + to);
      p.view = to;
    }
    const pics = new Map();   // the picture's path → { view, src, error }
    function figureParts(text) {
      // the plot lines and the picture lines, in the order they stand
      const cuts = [];
      text.replace(FIG_LINE, (m, file, off) => { cuts.push({ at: off, len: m.length, m, file }); return m; });
      text.replace(PIC_LINE, (m, alt, addr, off) => { cuts.push({ at: off, len: m.length, pic: addr, alt }); return m; });
      cuts.sort((a, b) => a.at - b.at);
      const parts = [];
      let from = 0;
      for (const c of cuts) {
        if (c.at < from) continue;
        parts.push({ md: text.slice(from, c.at) });
        if (c.pic !== undefined) parts.push({ pic: c.pic, alt: c.alt });
        else {
          const tag = c.m.match(/<iframe\s[^>]*>/i);
          const attr = n => { const x = tag && tag[0].match(new RegExp('\\b' + n + '="([^"]*)"', 'i')); return x ? x[1] : ''; };
          const h = parseInt(attr('height'), 10);
          parts.push({ fig: c.file, title: attr('title'), height: h >= 200 && h <= 1600 ? h : 500 });
        }
        from = c.at + c.len;
      }
      parts.push({ md: text.slice(from) });
      return parts.filter(x => x.fig || x.pic !== undefined || x.md.trim());
    }
    function figureHtml(part) {
      if (part.pic !== undefined) return `<div class="gappic" data-pic="${esc(part.pic)}" data-pic-alt="${esc(part.alt)}"></div>`;
      return `<div class="gapfig" data-fig="${esc(part.fig)}" data-fig-title="${esc(part.title)}" data-fig-height="${part.height}"></div>`;
    }
    function fillPictures(scope) {
      scope.querySelectorAll('.gappic[data-pic]').forEach(el => {
        const addr = el.getAttribute('data-pic');
        const alt = el.getAttribute('data-pic-alt') || '';
        const m = PIC_SRC.exec(addr);
        const path = m ? m[1] : '';
        let p = path ? pics.get(path) : null;
        if (!p) {
          p = { view: 'loading', src: '', error: '' };
          if (!path) { p.error = 'not a picture of this site'; picMove(p, 'failed'); }
          else {
            pics.set(path, p);
            Promise.resolve(opts.fetchFigure ? opts.fetchFigure(path) : null).then(r => {
              if (p.view !== 'loading') return;
              if (r && r.ok && r.data && typeof r.data.image === 'string' && /^data:image\/(?:svg\+xml|png|jpeg|webp);base64,/.test(r.data.image)) { p.src = r.data.image; picMove(p, 'shown'); }
              else { p.error = (r && r.error) || 'could not be loaded'; picMove(p, 'failed'); }
              fillPictures(D.shadow);
            }).catch(() => { if (p.view === 'loading') { p.error = 'could not be loaded'; picMove(p, 'failed'); fillPictures(D.shadow); } });
          }
        }
        el.textContent = '';
        const say = (cls, text) => { const d = document.createElement('div'); d.className = 'gaptext ' + cls; d.textContent = text; el.appendChild(d); };
        if (p.view === 'loading') { say('wait', 'loading the picture…'); return; }
        if (p.view === 'failed') { say('reason', (alt ? alt + ' ' : '') + '(picture not available)'); return; }
        const img = document.createElement('img');
        img.className = 'gappic-img';
        img.alt = alt;
        img.src = p.src;
        img.addEventListener('error', () => { el.textContent = ''; say('reason', (alt ? alt + ' ' : '') + '(picture not available)'); });
        el.appendChild(img);
        if (alt) { const c = document.createElement('div'); c.className = 'gappic-cap'; c.textContent = alt; el.appendChild(c); }
      });
    }
    function fillFigures(scope) {
      fillPictures(scope);
      scope.querySelectorAll('.gapfig[data-fig]').forEach(el => {
        const path = el.getAttribute('data-fig');
        let f = figs.get(path);
        if (!f) {
          f = { view: 'loading', html: '', url: '', error: '', timer: null, win: null };
          figs.set(path, f);
          Promise.resolve(opts.fetchFigure ? opts.fetchFigure(path) : null).then(r => {
            if (f.view !== 'loading') return;
            f.url = (r && r.url) || '';
            if (r && r.ok && r.data && typeof r.data.html === 'string') { f.html = r.data.html; figMove(f, 'framing'); }
            else { f.error = (r && r.error) || 'could not be loaded'; figMove(f, 'failed'); }
            fillFigures(D.shadow);
          }).catch(() => { if (f.view === 'loading') { f.error = 'could not be loaded'; figMove(f, 'failed'); fillFigures(D.shadow); } });
        }
        paintFigure(el, f, el.getAttribute('data-fig-title') || 'Interactive figure', Number(el.getAttribute('data-fig-height')) || 500, path);
      });
    }
    function paintFigure(el, f, title, height, path) {
      el.textContent = '';
      const say = (cls, text) => { const d = document.createElement('div'); d.className = 'gaptext ' + cls; d.textContent = text; el.appendChild(d); return d; };
      if (f.view === 'loading') { say('wait', 'loading the figure…'); return; }
      if (f.view === 'failed') { say('reason', 'The interactive figure (' + path + ') is not shown here: ' + f.error + '.'); return; }
      if (f.view === 'link') {
        const d = say('', 'The page you are on does not allow the figure to be drawn in this panel. ');
        if (f.url) { const a = document.createElement('a'); a.href = f.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'Open the figure in a tab'; d.appendChild(a); }
        return;
      }
      // framing or frame: a fresh frame (a re-drawn panel makes a new element, which loads again)
      const fr = document.createElement('iframe');
      fr.className = 'figframe';
      fr.setAttribute('sandbox', 'allow-scripts');
      fr.setAttribute('referrerpolicy', 'no-referrer');
      fr.setAttribute('title', title);
      fr.style.height = height + 'px';
      if (f.view === 'frame') figMove(f, 'framing');
      clearTimeout(f.timer);
      f.win = null;
      let frameUrl = '';
      try { frameUrl = typeof opts.figureFrameUrl === 'function' ? String(opts.figureFrameUrl() || '') : ''; } catch { frameUrl = ''; }
      if (!frameUrl) { clearTimeout(f.timer); figMove(f, 'link'); paintFigure(el, f, title, height, path); return; }
      fr.src = frameUrl;
      el.appendChild(fr);
      f.win = fr;
      f.timer = setTimeout(() => {
        // no sign of life: the host page's policy refused the frame
        if (f.view === 'framing' && f.win === fr) { figMove(f, 'link'); fillFigures(D.shadow); }
      }, FIG_READY_MS);
      el.setAttribute('data-fig-view', f.view);
    }
    // the frame says it is alive: it is sent the page, once, and the plot is drawn
    window.addEventListener('message', e => {
      if (!e.data || e.data.bfFigure !== 'ready') return;
      for (const f of figs.values()) {
        if (f.view === 'framing' && f.win && f.win.contentWindow === e.source) {
          clearTimeout(f.timer);
          figMove(f, 'frame');
          try { f.win.contentWindow.postMessage({ bfFigureHtml: f.html }, '*'); } catch { /* gone */ }
          const holder = f.win.closest ? f.win.closest('.gapfig') : null;
          if (holder) holder.setAttribute('data-fig-view', 'frame');
        }
      }
    });
    function setGapEdit(key) { D.gapEdit = key || null; render(); return true; }
    function gapBlockHtml(target, r, g) {
      if (g.mode === 'removed') return '';
      const key = gapKeyOf(target, r, g);
      const who = g.agent ? g.agent.charAt(0).toUpperCase() + g.agent.slice(1) : '';
      const needsEdit = AGENT_GAP_TEXT_MODES.indexOf(g.mode) !== -1 && GAP_TK_MARK.test(String(g.text || ''));
      const state = needsEdit ? 'needs an edit' : g.mode === 'pending' ? 'writing…' : g.mode === 'failed' ? 'not written'
        : g.mode === 'edited-by-reader' ? 'edited by you' : g.mode === 'adopted-by-reader' ? 'made yours'
        : g.mode === 'pasted-by-reader' ? 'pasted by you' : '';
      const editing = D.gapEdit === key;
      const body = editing
        ? `<textarea class="gapedit" data-gap-key="${esc(key)}" rows="4">${esc(String(g.text || ''))}</textarea>`
          + `<div class="gapacts"><button class="rebtn" data-act="gap-save" data-gap-key="${esc(key)}" type="button">save</button>`
          + `<button class="rebtn" data-act="gap-cancel" type="button">cancel</button></div>`
        : g.mode === 'pending' ? '<div class="gaptext wait">the agent is writing this passage…</div>'
        : g.mode === 'failed' ? `<div class="gaptext reason">${esc(String(g.reason || 'not written'))}</div>`
        : figureParts(String(g.text || '')).map(x => (x.fig || x.pic !== undefined) ? figureHtml(x)
          : `<div class="ctext md gaptext" data-md="${esc(mdSlot(x.md))}"></div>`).join('');
      const acts = editing ? '' : (GAP_ACTS[g.mode] || []).map(a =>
        `<button class="rebtn gapbtn" data-act="gap" data-op="${a}" data-gap-key="${esc(key)}" data-target="${esc(target)}" data-ts="${esc(r.ts)}" data-gap="${esc(g.id)}" type="button" title="${esc(GAP_ACT_TIPS[a])}">${GAP_ACT_WORDS[a]}</button>`).join('');
      const marks = boxMarksHtml(g.mode === 'edited-by-reader' || g.mode === 'adopted-by-reader' ? 'ai-and-author' : 'ai', who);
      const stateHtml = state ? `<span class="gapstate">${esc(state)}</span>` : '';
      // THE INSTRUCTION, behind a real disclosure (a <details>: a button by click and by keyboard, closed unless the reader opened it; the open ones are D.gapWhy, one set,
      // changed by the `toggle` event alone): the robot and the agent's name show; opened, the words the reader asked with show above the passage
      const head = g.mode === 'pasted-by-reader' ? `<div class="gaphead">${marks}${stateHtml}</div>`
        : `<details class="gapwhy" data-gap-key="${esc(key)}"${D.gapWhy.has(key) ? ' open' : ''}><summary class="gaphead" title="Show the instruction" aria-label="Show the instruction">${marks}`
          + `<span class="gapwho">${esc(g.agent || 'agent')}</span>${stateHtml}</summary><div class="gapask">${esc(g.instruction || '')}</div></details>`;
      return `<div class="gapblock ${esc(g.mode)}" data-gap="${esc(g.id)}">`
        + head
        + body
        + (needsEdit ? '<div class="gapneeds">This passage holds letters your site keeps for marking agents\' passages, so it cannot be published as it is: edit it.</div>' : '')
        + gapUsedHtml(g)
        + (acts ? `<div class="gapacts">${acts}</div>` : '')
        + '</div>';
    }
    // WHERE A PASSAGE CAME FROM (the companion's private record, oneshot TK_USED): one quiet line, and the addresses and note paths
    // it used, as text (never links: the owner copies one if they want it)
    function gapUsedHtml(g) {
      const src = g && g.sources;
      const list = src ? [...(src.web || []), ...(src.notes || [])] : [];
      // (fetches its rules refused: a run that read your notes fetches only from the sites its instruction names; `note`: e.g. fetching off)
      const refused = src && Array.isArray(src.refused) ? src.refused : [];
      const note = src && src.note ? String(src.note) : '';
      if (!g || ((!g.used || g.used === 'none' || !list.length) && !refused.length && !note)) return '';
      const said = g.used === 'both' ? 'used the web and your notes' : g.used === 'web' ? 'used the web' : g.used === 'notes' ? 'used your notes'
        : refused.length ? 'tried to fetch a page' : 'about this passage';
      return `<details class="gapused"><summary>${esc(said)}</summary>${list.map(x => `<div class="gapsrc">${esc(String(x))}</div>`).join('')}`
        + `${refused.map(x => `<div class="gapsrc">not fetched (not a site the instruction names): ${esc(String(x))}</div>`).join('')}`
        + `${note ? `<div class="gapsrc">${esc(note)}</div>` : ''}</details>`;
    }
    function gapBodyHtml(target, r) {
      const text = String(r.text || '');
      // (a message stored while the bracket alias was a gap is read that way; nothing else ever is)
      const found = TKG.gapsFor ? TKG.gapsFor(text, r.gaps) : TKG.parseGaps(text);
      let out = '';
      let at = 0;
      found.forEach((f, i) => {
        const g = r.gaps[i] && r.gaps[i].instruction === f.instruction ? r.gaps[i] : null;
        const before = TKG.unescape(text.slice(at, f.start));
        if (before.trim()) out += `<div class="ctext md" data-md="${esc(mdSlot(before))}"></div>`;
        out += g ? gapBlockHtml(target, r, g) : `<div class="ctext md" data-md="${esc(mdSlot(text.slice(f.start, f.end)))}"></div>`;
        at = f.end;
      });
      const after = TKG.unescape(text.slice(at));
      if (after.trim()) out += `<div class="ctext md" data-md="${esc(mdSlot(after))}"></div>`;
      return out;
    }
    async function gapAction(btn) {
      const op = btn.dataset.op;
      if (op === 'edit') { setGapEdit(btn.dataset.gapKey); return; }
      const r = await cb('onGap')({ thread_id: btn.dataset.target === PAGE_TARGET ? '' : btn.dataset.target,
        ts: btn.dataset.ts, gap_id: btn.dataset.gap, action: op });
      if (!r || r.ok === false) setFootNote('error', (r && r.error) || 'could not change that passage');
    }
    async function gapSave(btn) {
      const key = btn.dataset.gapKey;
      const box = D.shadow && D.shadow.querySelector(`textarea.gapedit[data-gap-key="${key.replace(/"/g, '\\"')}"]`);
      const [target, ts, id] = String(key).split('|');
      const r = await cb('onGap')({ thread_id: target === PAGE_TARGET ? '' : target, ts, gap_id: id, action: 'edit', text: box ? box.value : '' });
      if (!r || r.ok === false) { setFootNote('error', (r && r.error) || 'could not save that passage'); return; }
      setGapEdit(null);
    }

    // THE ONE PLACE a message with agent blocks in it is turned into HTML, for the panel's card (replyHtml) and the bubble's (bubbleCardHtml): the reader's words and each
    // /tk gap drawn as the agent's block. '' when the message has none (the caller draws it as an ordinary message).
    function gapAware(target, r, bot) {
      return (!bot && Array.isArray(r.gaps) && r.gaps.length && TKG) ? gapBodyHtml(target, r) : '';
    }
    function replyHtml(target, r, mine) {
      if (isAgentCard(r)) return agentCardHtml(target, r);
      const bot = isBot(r.author);
      // edit is restricted to the user's own messages (the server refuses the
      // rest); delete is allowed on anything, so a bad bot answer can be pruned.
      // Copy is on every message, whoever wrote it — it is the one control
      // here that takes nothing away.
      // "copied ✓" is a piece of STATE, not a piece of DOM: a stream landing
      // in another thread rebuilds this whole pane, and a confirmation that
      // vanishes half a second after the click is a confirmation nobody sees
      // A RESTORED message came out of a council session record, not out of
      // this companion's page file (workspace.mjs sessionTail). Nothing here
      // owns it: there is nothing to edit and nothing to delete, and its `ts`
      // is an address rather than a date, so it is offered neither control and
      // shows no time. Copy stays — it takes nothing away.
      const own = !!r.restored;
      const acts = msgActsHtml(target, r, mine, true);
      // EVERY message is markdown now, whoever wrote it — people paste links
      // into their own comments and expect them to be links. Same renderer as
      // the bots get, which is the point: it builds DOM with createElement and
      // textContent (never an HTML string), and only http/https urls become
      // anchors. What is STORED stays the raw markdown; only the rendering
      // changes, which is why the editor reads msg.text and not this DOM.
      // A capped answer with a longer version behind it (bridge-system-prompt
      // rule 1) arrives as one message with one `<!--more-->` line in it. The
      // head reads as the whole reply; the tail folds behind the same quiet
      // disclosure the tools row uses, and the reader's choice is remembered
      // per message for the session, like every other fold here.
      const cut = autoFold(splitMore(r.text));
      const mkey = target + '|' + r.ts + '|more';
      const mopen = !!D.moreOpen[mkey];
      const body = isEditOf(D.edit, target, r) ? editBoxHtml(D.edit)
        // a message of the reader's with /tk gaps in it: its words, with each
        // gap drawn as an agent block inside the bubble (gapBodyHtml)
        : gapAware(target, r, bot) ? gapAware(target, r, bot)
        : cut.more
        ? `<div class="ctext md" data-md="${esc(mdSlot(cut.head))}"></div>` +
          `<div class="more${mopen ? ' open' : ''}" data-more="${esc(mkey)}">` +
          `<button class="more-head" data-act="more" data-key="${esc(mkey)}" type="button" aria-expanded="${mopen}">` +
          `<span class="caret">▸</span><span class="more-label">${mopen ? 'less' : 'more'}</span></button>` +
          `<div class="more-body"${mopen ? '' : ' hidden'}>` +
          `<div class="ctext md" data-md-cont="1" data-md="${esc(mdSlot(cut.more))}"></div></div></div>`
        // A message with no words is a strikeout filed without a note — the
        // mark on the page WAS the message. Rendered as the quiet line it is
        // rather than as an empty bubble, which would read as a bug.
        : !String(r.text || '').trim()
          ? `<div class="ctext wordless">the passage was struck through, with no note</div>`
        : `<div class="ctext md" data-md="${esc(mdSlot(r.text))}"></div>`;
      // the agent's own class carries its typeface (drawer.css --font-claude /
      // --font-codex); the colour rides the same rule through speakerColor
      const who = agentOf(r.author);
      return `<div class="reply${bot ? ' bot' : ''}${who ? ' ' + who : ''}${mine ? ' mine' : ''}${own ? ' restored' : ''}" data-ts="${esc(r.ts)}" data-author="${esc(r.author)}"${own ? ' data-restored="1"' : ''} style="--author:${speakerColor(r.author)}">
        <span class="who"><span class="author">${esc(r.author)}</span>${bot ? '<span class="badge bot-badge">bot reply</span>' : ''}${r.edited ? '<span class="edited">(edited)</span>' : ''}<span class="when">${esc(when(r.ts))}</span></span>
        ${body}${checkStampHtml(r)}${acts}${
          D.projects.declined.indexOf(String(r.ts)) < 0 ? fileChipHtml(r) : ''}${
          strikeChipHtml(r, target)}${
          questionChipHtml(r, target)}${
          lassoChipHtml(r)}${
          suggestStackHtml(r, target)}</div>`;
    }

    // Tool activity (msg.kind === 'tools') is process detail, not an answer: a
    // slim collapsed disclosure, no author, no badge, nothing that competes
    // with the real text. Every tools message in a bot's turn merges into ONE
    // row, and the row is always hoisted above that turn's answer — the stream
    // may deliver a tool summary after the reply it belongs to, but the reading
    // order is fixed: user message → one "Explored" row → bot reply.
    // Messages with no `kind` (all stored data from before this) are untouched.
    function toolsHtml(target, group) {
      let steps = 0, head = '';
      const parts = [];
      for (const m of group) {
        const lines = String(m.text == null ? '' : m.text).split('\n')
          .map(s => s.replace(/\s+$/, '')).filter(s => s.trim());
        if (!lines.length) continue;
        // a multi-line summary is "<header>\n<step>\n<step>"; a lone line is
        // itself one step
        if (lines.length > 1) { if (!head) head = lines[0].trim(); steps += lines.length - 1; }
        else steps += 1;
        parts.push(lines.join('\n'));
      }
      if (!parts.length) return '';
      const text = parts.join('\n');
      head = head || 'Explored';
      const key = target + '|' + ((group[0] && group[0].ts) || '0');
      const open = !!D.toolsOpen[key];
      return `<div class="tools${open ? ' open' : ''}" data-tools="${esc(key)}">
        <button class="tools-head" data-act="tools" data-key="${esc(key)}" type="button" aria-expanded="${open}">
          <span class="caret">⌄</span><span class="tools-label">${esc(head)} · ${steps} step${steps === 1 ? '' : 's'}</span>
        </button>
        <pre class="tools-body"${open ? '' : ' hidden'}>${esc(text)}</pre>
      </div>`;
    }

    // A "span" is everything a bot produced between two user messages. Inside a
    // span the tools messages are pulled out, merged and emitted first, whatever
    // order they arrived in; the answers follow in their own order.
    // `kids` (nestMsgs) is what each message in the span draws under itself:
    // a summoned agent's cards, directly beneath the reply that summoned them.
    function unitHtml(target, span, kids) {
      const out = [];
      const tools = span.filter(x => x.kind === 'tools');
      if (tools.length) out.push(toolsHtml(target, tools));
      for (const r of span) {
        if (r.kind === 'tools') continue;
        out.push(replyHtml(target, r, !isBot(r.author) && sameAuthor(r.author)));
        if (kids && kids.has(r)) out.push(kidsHtml(target, kids.get(r)));
      }
      return out.join('');
    }

    // ---- a conversation's window (see msgWindowPlan) ----------------------
    // Every target has one: the page chat, the library chat and each comment
    // thread. D.msgWin holds its one value; nothing but moveMsgWindow writes it.
    //
    // THE one function that changes a window. `units` may be passed by a
    // caller that already has them (the draw); otherwise they are read from
    // the record. Returns whether the value changed.
    function moveMsgWindow(target, move, test, units) {
      if (!target) throw new Error('message window: no target');
      const was = D.msgWin[target] || null;
      const next = msgWindowMove(units || msgUnits(realMsgs(target)), was, move, test);
      if (next) D.msgWin[target] = next; else delete D.msgWin[target];
      return JSON.stringify(next) !== JSON.stringify(was);
    }
    // every window (but `except`'s) back to its newest stretch: a different
    // page, a deleted one, the panel reopened. Returns the targets whose
    // drawing changes.
    function resetMsgWindows(except) {
      const ts = Object.keys(D.msgWin).filter(t => t !== except);
      const wide = ts.filter(msgWidened);
      for (const t of ts) moveMsgWindow(t, 'reset');
      return wide;
    }
    // whether the reader is looking at more than a freshly opened one would show
    function msgWidened(target) {
      const units = msgUnits(realMsgs(target));
      return msgWindowPlan(units, D.msgWin[target]).start !== msgWindowPlan(units, null).start;
    }
    // Make one message drawable: whatever it takes, the window grows up to
    // it. `ts`/`author` name the message (author optional), `extra` is
    // another test (a suggestion id). A summoned agent's card is nested under
    // its parent's unit, so its parent counts as holding it.
    function widenTo(target, ts, author, extra) {
      const hit = m => !!m && ((ts != null && String(m.ts) === String(ts)
        && (author == null || String(m.author) === String(author))) || (extra ? !!extra(m) : false));
      const { kids } = nestMsgs(realMsgs(target));
      return moveMsgWindow(target, 'widen', m => hit(m) || (kids.get(m) || []).some(hit));
    }

    // The control at the TOP of a window: one quiet line, no card. In a chat
    // it is the same reveal the scroll gives, for a keyboard or a pane too
    // short to scroll; in a comment thread (a card is not its own scroller)
    // it is the only way up.
    function earlierHtml(target, hidden) {
      const more = hidden ? ` · ${hidden} more` : '';
      return `<button class="showmore earlier" data-act="earlier" data-target="${esc(target)}" type="button">Show earlier messages${more}</button>`;
    }

    // A conversation's messages: only the units in its window are built at
    // all — a 370-message chat costs the same twenty-odd units per redraw as
    // a short one. The first draw pins the window where it opened, so the
    // reply that arrives next adds at the bottom without moving the top.
    // Messages set aside by an edit (store.supersedeAfter) fold under one
    // line, "before the edit", in the place they were: kept, not deleted.
    // The outbox, the streaming block and the status chip are rendered by the
    // callers AFTER this, so they are always below the newest message.
    function msgsHtml(target, list) {
      const units = msgUnits(list);
      const { kids } = nestMsgs(list);
      if (units.length && msgWindowMode(D.msgWin[target]) === 'newest') moveMsgWindow(target, 'pin', null, units);
      const win = msgWindowPlan(units, D.msgWin[target]);
      const out = [];
      if (win.start > 0) out.push(earlierHtml(target, win.hidden));
      let aside = [], asideCount = 0;
      const flushAside = () => {
        if (!aside.length) return;
        const n = asideCount;
        out.push(`<details class="superseded"><summary>before the edit · ${n} message${n === 1 ? '' : 's'} set aside</summary>${aside.join('')}</details>`);
        aside = []; asideCount = 0;
      };
      for (let i = win.start; i < units.length; i++) {
        const html = unitHtml(target, units[i], kids);
        if (units[i].every(m => m.superseded)) {
          aside.push(html);
          asideCount += units[i].filter(m => m.kind !== 'tools').length;
          continue;
        }
        flushAside();
        out.push(html);
      }
      flushAside();
      return out.join('');
    }

    // Reveal the next stretch of older messages, and keep the message the
    // reader was looking at exactly where it was on screen: find the first
    // message showing at the top of the pane, note how far down the pane it
    // sits, redraw, and scroll by however far it moved. Never lands at the
    // foot — reading back is the opposite of that.
    function revealEarlier(target) {
      if (!target || !D.mounted) return false;
      // older messages asked for: the reader is reading up, not at the foot
      if (footMode(D.footKeep) !== 'none') moveFoot('letgo');
      const card = D.shadow.querySelector('.card[data-thread="' + cssq(target) + '"]');
      const pane = card && card.closest('.pane');
      let anchor = null, off = 0;
      if (pane) {
        const pt = pane.getBoundingClientRect().top;
        const replies = [...card.querySelectorAll('.reply[data-ts]')];
        let el = replies.find(r => { const b = r.getBoundingClientRect(); return b.height > 0 && b.bottom > pt; });
        if (!el) el = replies[0];
        if (el) {
          anchor = { ts: el.getAttribute('data-ts'), author: el.getAttribute('data-author') };
          off = el.getBoundingClientRect().top - pt;
        }
      }
      if (!moveMsgWindow(target, 'reveal')) return false;
      // reading back through one thread is the reader doing something else:
      // a hold would pull the card's newest message back into view instead
      if (D.hold) holdOff();
      render();
      if (anchor && pane) {
        const now = [...D.shadow.querySelectorAll('.card[data-thread="' + cssq(target) + '"] .reply[data-ts]')]
          .find(r => r.getAttribute('data-ts') === anchor.ts && r.getAttribute('data-author') === anchor.author);
        if (now) pane.scrollTop += (now.getBoundingClientRect().top - pane.getBoundingClientRect().top) - off;
      }
      return true;
    }
    // The scroll half: the reader has moved UP and the "Show earlier" line is
    // on screen, or within REVEAL_MARGIN of it. Only an upward move counts, so
    // the scroll the reveal itself makes (downward, to keep the anchor still)
    // can never trigger the next one.
    function revealIfNearTop(pane) {
      const REVEAL_MARGIN = 200;
      if (!pane || pane.hidden) return false;
      const btn = pane.querySelector('.showmore.earlier[data-act="earlier"]');
      if (!btn) return false;
      const pr = pane.getBoundingClientRect(), br = btn.getBoundingClientRect();
      if (br.bottom < pr.top - REVEAL_MARGIN) return false;
      return revealEarlier(btn.getAttribute('data-target'));
    }

    // ---- the clock on a working agent card --------------------------------
    // The controller says when the build started; the card counts from there,
    // so a tab that was evicted and reloaded shows 41:12, not 0:00.
    setInterval(() => {
      // the drawer lives in a shadow root: query that, not the page
      const root = (D && D.shadow) || document;
      const els = root.querySelectorAll('.astatus[data-started]');
      for (const el of els) {
        const started = Number(el.getAttribute('data-started')) || 0;
        if (!started) continue;
        const t = Math.max(0, Math.floor(Date.now() / 1000 - started));
        const txt = 'working… ⏱ ' + Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0');
        const spin = el.querySelector('.spin');
        el.textContent = txt;
        if (spin) el.prepend(spin, ' ');
      }
    }, 1000);

    // ---- the typewriter ---------------------------------------------------
    // WHAT THIS IS NOT: artificial slowness. The bridge hands us text in
    // chunks whose size is an accident of the model's tokenizer and the
    // network — a sentence, then eleven characters, then nothing for a
    // second, then a paragraph. Painted as they land, an answer arrives in
    // visible lurches. The drain smooths only what has ALREADY ARRIVED: `text`
    // is everything received, `shown` is how much of it is on screen, and a
    // timer walks the second toward the first.
    //
    // The rate is not a constant, it is proportional to the backlog — each
    // tick reveals a fraction of what is waiting. Two things fall out of that
    // for free. A slow stream settles at a lag of a dozen characters (the
    // backlog can only grow until a fraction of it equals the arrival rate),
    // which reads as typing. And a burst — a whole paragraph at once, or a
    // stream that has ENDED — is drained in a few frames rather than typed out
    // at leisure: a finished answer is never held hostage by an animation.
    const TYPE_TICK_MS = 16;
    const TYPE_DIV = 8;        // 1/8th of the backlog per frame while it flows
    const TYPE_DONE_DIV = 3;   // …and a third of it once nothing more is coming
    const TYPE_MIN = 1;
    const TYPE_DONE_MIN = 12;
    let typeTimer = null;

    // The reader's setting is not the last word: a reader who has asked their
    // OS for less motion has already answered this question, and gets the
    // chunks exactly as they land. Read live rather than cached — the setting
    // can change under a running tab.
    function reducedMotion() {
      try { return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); }
      catch { return false; }
    }
    function typewriterOn() { return D.typeMode === 'type' && !reducedMotion(); }

    // The text of a stream as the reader is entitled to see it: the paced
    // slice in typewriter mode, everything received otherwise — and in both
    // cases with the room footer and the fold marker held back, exactly as
    // the full render has always held them back (see below).
    function streamBody(s) {
      const raw = typewriterOn()
        ? s.text.slice(0, Math.min(s.shown == null ? s.text.length : s.shown, s.text.length))
        : s.text;
      return stripMore(splitEnvelopes(raw).text);
    }
    // One stream's live <pre>, patched in place. Returns false when the block
    // is not on screen, which is the caller's cue to rebuild (or not).
    function paintStream(key) {
      const s = D.streams[key];
      if (!s) return true;
      // ALL of them, not the first: one live answer can be on screen twice —
      // once in the panel's card and once in a bubble beside the highlight —
      // and patching only the first would leave the other frozen mid-sentence.
      const pres = D.mounted && D.shadow
        ? [...D.shadow.querySelectorAll('.reply[data-stream="' + cssq(key) + '"] .stream-text')]
        : [];
      if (!pres.length) return false;
      const body = streamBody(s);
      for (const el of pres) el.textContent = body;
      // A BUBBLE IS ITS OWN SCROLLER, and the hold below is about the PANE, so
      // the bubble is followed first and unconditionally: its stack keeps its
      // foot in view while the answer grows, and the line to the highlight
      // keeps up with a bubble that is getting taller under it.
      for (const el of pres) {
        const bb = el.closest('.bbody');
        if (bb && bb.scrollHeight - bb.scrollTop - bb.clientHeight < 80) bb.scrollTop = bb.scrollHeight;
      }
      if (bubbleOpen()) placeAllBubbles();
      // a held thread keeps its landing while the answer grows into it — the
      // drain patches the <pre> without a render, so the hold has to be
      // re-applied here or the text types its way off the bottom of the pane
      if (D.hold && s.target === D.hold) { holdInView(); return true; }
      for (const el of pres) {
        const box = el.closest('.pane');
        if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 80) box.scrollTop = box.scrollHeight;
      }
      return true;
    }
    function typeStep(s) {
      const have = s.text.length, seen = Math.min(s.shown || 0, have);
      if (seen >= have) return false;
      const backlog = have - seen;
      const div = s.done ? TYPE_DONE_DIV : TYPE_DIV;
      const min = s.done ? TYPE_DONE_MIN : TYPE_MIN;
      s.shown = Math.min(have, seen + Math.max(min, Math.ceil(backlog / div)));
      return true;
    }
    function typeDrain() {
      let behind = false;
      for (const k of Object.keys(D.streams)) {
        const s = D.streams[k];
        if (!typeStep(s)) continue;
        // No block on screen means nobody is watching this one — a filtered
        // card, a thread the reader is not looking at. There is nothing to
        // pace for them, and rebuilding the whole drawer sixty times a second
        // on a page we are a guest on to animate something invisible would be
        // indefensible. It simply catches up; the next render shows it whole.
        if (!paintStream(k)) { s.shown = s.text.length; continue; }
        if (s.text.length > s.shown) behind = true;
      }
      if (!behind) stopTyping();
    }
    function startTyping() {
      if (typeTimer || !typewriterOn()) return;
      typeTimer = setInterval(typeDrain, TYPE_TICK_MS);
    }
    function stopTyping() {
      if (typeTimer) { clearInterval(typeTimer); typeTimer = null; }
    }

    const streamKeysFor = target =>
      Object.keys(D.streams).filter(k => D.streams[k].target === target);
    // One live block. Split out for the same reason outboxEntryHtml was: the
    // bubble's stack needs its cards one at a time, and a bot answering into a
    // bubble must be the same block it would be in the panel.
    function streamHtml(k) {
      {
        const s = D.streams[k];
        const who = agentOf(s.who);
        // the room footer is being typed in front of the reader on a live
        // stream: hold it back here too, or a finished answer visibly grows a
        // set of JSON braces and then loses them again
        // …and the "▸ more" marker with it: mid-stream there is nothing to
        // fold yet (the fold needs a settled message to key its state on), so
        // the preview shows the whole answer and simply does not show the seam
        const text = streamBody(s);
        return `<div class="reply bot streaming${who ? ' ' + who : ''}${s.agent ? ' agent' : ''}" data-stream="${esc(k)}" style="--author:${authorColor(s.who)}">
          <span class="who"><span class="author">${esc(s.who)}</span><span class="badge bot-badge">${s.agent ? 'building…' : 'writing…'}</span></span>
          <pre class="stream-text">${esc(text)}</pre></div>`;
      }
    }
    // an agent's live stream is typed inside its working card (agentCardHtml)
    // when that card is on screen; only a stream with no card falls through
    // to a block of its own
    function agentCardOnScreen(target, id) {
      return realMsgs(target).some(m => isAgentCard(m) && m.agent.id === id && m.kind !== 'tools');
    }
    function streamsHtml(target) {
      return streamKeysFor(target)
        .filter(k => !(D.streams[k].agent && agentCardOnScreen(target, D.streams[k].agent.id)))
        .map(streamHtml).join('');
    }

    // ---- who is working ---------------------------------------------------
    // Roster = whoever turn-start named; if it named nobody (older companion)
    // fall back to whoever has actually been seen streaming. The spinning ring
    // then follows the *live* speaker — the `model` on the incoming stream
    // events — so on an @all turn the floor visibly passes from one agent to the
    // other. Between streams (thinking, tool time) the ring stays with whoever
    // spoke last; before any stream at all it sits on the first named agent.
    const AGENT_ORDER = ['claude', 'codex'];
    function agentsFor(target) {
      const t = D.turns[target] || {};
      const named = t.agents || [];
      const list = named.length ? named : (t.live || []);
      return list.slice().sort((a, b) => AGENT_ORDER.indexOf(a) - AGENT_ORDER.indexOf(b));
    }
    function speakerFor(target) {
      const roster = agentsFor(target);
      const s = (D.turns[target] || {}).speaker;
      return (s && roster.indexOf(s) !== -1) ? s : (roster[0] || null);
    }
    function workingLabel(targets) {
      const seen = [];
      for (const t of targets) for (const a of agentsFor(t)) if (seen.indexOf(a) === -1) seen.push(a);
      seen.sort((a, b) => AGENT_ORDER.indexOf(a) - AGENT_ORDER.indexOf(b));
      if (!seen.length) return 'agents are working…';
      if (seen.length === 1) return seen[0] + ' is working…';
      return seen.join(' + ') + ' are working…';
    }
    function chipAvatars(targets) {
      const roster = [], speaking = [];
      for (const t of targets) {
        for (const a of agentsFor(t)) if (MARKS[a] && roster.indexOf(a) === -1) roster.push(a);
        const s = speakerFor(t);
        if (s && MARKS[s] && speaking.indexOf(s) === -1) speaking.push(s);
      }
      if (!roster.length) return '';
      roster.sort((a, b) => AGENT_ORDER.indexOf(a) - AGENT_ORDER.indexOf(b));
      return '<span class="chip-agents">' +
        roster.map(a => avatarHtml(a, speaking.indexOf(a) !== -1)).join('') + '</span>';
    }
    // a companion that names nobody at all still gets an honest chip
    const chipBody = targets => chipAvatars(targets) || `<span class="spin">◐</span>agents are working…`;

    // The chip and the note are two different facts and can both be true at
    // once: a `chat`/`error` event now arrives MID-TURN (the companion denies
    // every bot file-write and says so, then lets the turn finish). Showing
    // only the chip would swallow that message, and showing only the note
    // would claim the turn had stopped when it has not.
    // Everything here reads the chat's ONE turn value (D.turns, TURN_MODES).
    // A wait is a live state, so it looks like one: the same ◐ the working chip
    // falls back to. Flat text next to a composer reads as something that has
    // stalled — which is exactly how "queued…" was being read while the bridge
    // spent twenty seconds waking up.
    function statusHtml(target) {
      const note = D.notes[target];
      const noteHtml = note
        ? `<div class="status-chip${note.err ? ' err' : ''}">${esc(note.text)}${note.dismissable
          ? `<button class="nx" type="button" data-act="note-x" data-target="${esc(target)}" aria-label="dismiss">✕</button>` : ''}</div>` : '';
      const t = D.turns[target];
      const mode = turnMode(t);
      if (mode === 'waiting') return `<div class="status-chip"><span class="spin">◐</span>${esc(t.text)}</div>` + noteHtml;
      if (mode === 'lost') return `<div class="status-chip">${esc(TURN_LOST_TEXT)}</div>` + noteHtml;
      if (mode !== 'working' && mode !== 'stopping') return noteHtml;
      const watchHtml = t.watching
        ? '<div class="status-chip"><span class="spin">◐</span>Gemini is watching the video…</div>' : '';
      const tail = mode === 'stopping'
        ? '<span class="stopping">stopping…</span>'
        : '<button class="stop" data-act="interrupt" type="button" title="stop this turn">✕ stop</button>';
      return `<div class="status-chip" aria-label="${esc(workingLabel([target]))}">${chipBody([target])}${tail}</div>`
        + watchHtml + noteHtml;
    }

    // The composer is NEVER frozen by a send in flight: the message has already
    // left it (see D.outbox) and the next one can be typed straight away. The
    // one exception is a brand-new thread, where a second send before the
    // server has minted an id would create a second thread for the same
    // passage — that button waits.
    // ---- lasso: what the reader brought into this chat --------------------
    //
    // TWO ROWS, both above the composer, and they are different things.
    //
    //   the STRIP — what is attached to this chat, from now on. Small chips
    //     with a ✕, like the council's attachment strip. It is state: it
    //     survives a reload because it is on the page record.
    //   the FIND — what a `/lasso …` (or a bot's `lasso:` line) just turned
    //     up. Offers, nothing more: a title, what kind of thing it is, the
    //     line that matched, and a button. Nothing attaches without a click,
    //     and "dismiss" throws the whole row away without attaching anything.
    //
    // Only page chat and the library carry the strip: an attachment belongs to
    // the CHAT, and a comment thread is not one. A `/lasso` typed in a thread
    // composer still searches, and still attaches to the page's chat — which
    // is where the bots read it from.
    const lassoAttachments = () => {
      const rec = D.view === 'pages' ? (D.library && D.library.page) : D.page;
      return (rec && Array.isArray(rec.attachments)) ? rec.attachments : [];
    };
    const KIND_WORD = { page: 'page', chat: 'chat', file: 'file', web: 'web' };
    // A row that FAILED (a link the companion could not fetch) still shows —
    // an empty result row is the thing this whole path exists to stop — but it
    // carries no button: there is nothing on disk to attach.
    const lassoRowHtml = r => `<div class="lassorow${r.failed ? ' failed' : ''}">
        <span class="lassow"><b>${esc(r.title || r.id || '')}</b>
          <span class="lassokind">${esc(KIND_WORD[r.kind] || r.kind || '')}</span>
          <span class="lassohit">${esc(r.hit || '')}</span></span>
        ${r.failed ? '' : `<button class="rebtn" type="button" data-act="lasso-attach"
          data-kind="${esc(r.kind || '')}" data-id="${esc(r.id || '')}"
          ${D.lasso.busy === String(r.id) ? 'disabled' : ''}>attach</button>`}
      </div>`;
    /** The find row, wherever it was asked for — a composer, or a bot's reply. */
    function lassoFindHtml(find) {
      if (!find) return '';
      // a link lasso that went through: one quiet line, nothing to press
      if (find.done) {
        return `<div class="lassofind lassodone"><div class="lassohead"><span>lasso · ${esc(find.done)}</span></div></div>`;
      }
      const rows = Array.isArray(find.results) ? find.results : [];
      // THE HEADER SAYS WHAT HAPPENED, in one line and in plain words. The
      // companion writes it (lasso.headline) because the companion is what
      // knows which of the four things happened — a search, a fetched link, a
      // page the reader had already annotated, or a fetch that failed. The
      // fallback here is for the states the drawer reaches on its own: an
      // attach that was refused, and an old companion with no `head` at all.
      // It is never the bare words of an error with nothing around them.
      // The companion's line wins where there is one: it is composed from
      // what happened (lasso.headline) and already carries the failure in
      // words. `err` is the drawer's OWN failure — an attach that was refused
      // — and the two never coexist, because setting one clears the other.
      const head = find.head
        ? esc(find.head)
        : find.err
          ? `lasso · ${esc(find.err)}`
          : rows.length
            ? `lasso · ${rows.length} match${rows.length === 1 ? '' : 'es'} for “${esc(find.query)}”`
            : `lasso · nothing matched “${esc(find.query)}” — try other words, or paste a link or a file path`;
      return `<div class="lassofind">
        <div class="lassohead"><span>${head}</span>
          ${rows.length > 1 ? `<button class="rebtn" type="button" data-act="lasso-all">attach all</button>` : ''}
          <button class="rebtn no" type="button" data-act="lasso-dismiss">dismiss</button></div>
        ${rows.map(lassoRowHtml).join('')}</div>`;
    }
    function lassoHtml(target) {
      const strip = (target === PAGE_TARGET || target === LIBRARY_TARGET)
        ? lassoAttachments() : [];
      const stripHtml = strip.length
        ? `<div class="lassostrip">${strip.map(a => `<span class="lassochip" title="${esc(a.summary || '')}">
            <span class="lassokind">${esc(KIND_WORD[a.kind] || a.kind || '')}</span>${esc(a.title)}
            <button class="lassox" type="button" data-act="lasso-x" data-path="${esc(a.path)}"
              aria-label="detach ${esc(a.title)}">✕</button></span>`).join('')}</div>`
        : '';
      // its own class: "looking…" and a finished, empty result are different
      // states and a test (or a reader) that cannot tell them apart will read
      // a slow search as a search that found nothing
      const busy = (D.lasso.searching === target)
        ? `<div class="lassofind lassobusy"><div class="lassohead"><span>looking…</span></div></div>` : '';
      // NEVER both: a search in flight must not leave the LAST search's
      // matches on screen under a "looking…" line, or the reader clicks attach
      // on a row that is about to be replaced.
      const find = (!busy && D.lasso.target === target) ? lassoFindHtml(D.lasso) : '';
      return stripHtml + busy + find;
    }
    // …and the same offers under a BOT's reply, when it ended with
    // `lasso: <words>` and the companion ran the search for it (server.mjs
    // lifts the line into `msg.lasso`). Same rows, same buttons, same rule:
    // the bot asked, the reader decides.
    function lassoChipHtml(msg) {
      const l = msg && msg.lasso;
      if (!l || !l.query) return '';
      if (D.lasso.declined.indexOf(String(msg.ts)) >= 0) return '';
      return lassoFindHtml({ query: l.query, results: l.results || [], head: l.head || '', err: '' })
        .replace('class="lassofind"', 'class="lassofind frombot"');
    }

    // WHAT THE COMPANION CHECKED. `msg.checks` (checks.mjs, stamped at the
    // choke point in server.mjs) is the one thing on a bot reply with no button
    // on it: a quote of six words or more that the bot presented as coming from
    // the page either is in the page's text or is not, and nothing was asked to
    // think about that. A stamp, never an edit — the reply stands exactly as
    // written, and the reader decides what a failed quote means.
    //
    // Absent when there was nothing checkable or nothing to check against, so a
    // reply with no stamp says nothing either way. (checks.stampOf is the twin
    // of this; the drawer cannot import from the companion, which is why it is
    // written twice and tested against the same fixtures — the anchor.js
    // arrangement, for the same reason.)
    function checkStamp(list) {
      const rows = (Array.isArray(list) ? list : []).filter(c => c && c.detail);
      if (!rows.length) return null;
      const bad = rows.filter(c => !c.ok);
      const title = (bad.length ? bad : rows)
        .map(c => `${c.detail}: “${c.quote || ''}”`).join('\n');
      if (!bad.length) {
        return { ok: true, title,
          label: rows.length === 1 ? 'quote checked' : `${rows.length} quotes checked` };
      }
      const first = bad[0];
      const label = first.kind === 'now-reads' ? 'the new wording is not in the file'
        : first.kind === 'page' ? `quote not found on page ${first.page}`
          : 'quote not found in the page';
      return { ok: false, title,
        label: bad.length > 1 ? `${label} (+${bad.length - 1} more)` : label };
    }

    function checkStampHtml(msg) {
      const s = checkStamp(msg && msg.checks);
      if (!s) return '';
      return `<span class="chkstamp${s.ok ? ' ok' : ' warn'}" title="${esc(s.title)}">`
        + `${s.ok ? '✓' : '⚠'} ${esc(s.label)}</span>`;
    }

    // ---- dictation ---------------------------------------------------------
    // Every composer (page chat, a comment thread, a bubble, the library)
    // carries a mic: tap to record, tap again to stop, and the words whisper
    // heard land in THAT composer's box for editing — never sent on their own.
    // Tap/tap rather than hold-to-talk, which is unreliable on iPhone. The
    // state is one object because only one recording can be running.
    //
    // THE MODES, named, in one field (MIC.mode), moved only by micSet:
    //   idle          nothing happening; a tap starts asking
    //   asking        the browser's microphone prompt is up (getUserMedia)
    //   recording     the recorder is running; a tap stops it
    //   stopping      the recorder was told to stop; its last data is coming
    //   transcribing  the clip is with the companion
    // A tap acts only in idle and recording. It used to act whenever there was
    // no recorder yet — so a second tap while the permission prompt was up
    // started a second recording, overwrote the first stream, and left the
    // microphone on until the tab closed.
    // …and 'tidying': the words are back from whisper and off to a bot to be
    // made terse (TIDY_MIN_WORDS and below skip it: a short note is terse
    // already). The box fills in when the bot answers, or with the raw words
    // when it does not.
    const MIC_MODES = Object.freeze(['idle', 'asking', 'recording', 'stopping', 'transcribing', 'tidying']);
    const MIC_MOVES = Object.freeze({
      idle: ['asking'],
      asking: ['recording', 'idle'],
      recording: ['stopping', 'idle'],
      stopping: ['transcribing', 'idle'],
      transcribing: ['tidying', 'idle'],
      tidying: ['idle'],
    });
    // How the recording was stopped, named, decided at the stop and read at
    // the finish: 'keep' (the mic tap, Enter, the time limit — the words land
    // in the box for the reader to send), 'drop' (Esc — the clip is thrown
    // away), 'finish' (the hotkey letter again — the words land AND the
    // comment is sent; nothing heard means nothing added: a strike is filed
    // bare, a highlight that was only ever going to carry the words is let go).
    const MIC_STOPS = Object.freeze(['keep', 'drop', 'finish']);
    const MIC = { avail: 'unknown', reason: '', target: null, mode: 'idle', rec: null, stream: null,
      chunks: [], timer: null, stop: 'keep', box: null, caret: null, asked: 0 };
    // THE AVAILABILITY of dictation on this computer, named, in one field
    // (MIC.avail), moved only by micAvailSet, which refuses a move not in
    // MIC_AVAIL_MOVES (a status is only ever replaced by an answer, never
    // taken back to 'unknown'):
    //   unknown      the companion has not answered yet; no button
    //   ready        a model is there; a tap records
    //   missing      no model or no whisper-cli; the button shows, dimmed, and
    //                a tap says what is missing instead of recording
    //   unsupported  this page has no microphone API; no button
    const MIC_AVAILS = Object.freeze(['unknown', 'ready', 'missing', 'unsupported']);
    const MIC_AVAIL_MOVES = Object.freeze({
      unknown: ['ready', 'missing', 'unsupported'],
      ready: ['missing', 'unsupported'],
      missing: ['ready', 'unsupported'],
      unsupported: ['ready', 'missing'],
    });
    const MIC_MISSING_TEXT = 'Dictation needs a speech-to-text model on this computer, and none is installed. '
      + 'Ask your agent to set up dictation (see docs/dictation-setup.md), or keep typing.';
    const MIC_HINT = { asking: 'allow the microphone…', recording: 'recording… Enter or C/S/A to send, tap to stop',
      stopping: 'finishing the recording…', transcribing: 'transcribing…', tidying: 'making it terse…' };
    const TIDY_MIN_WORDS = 25;
    // What the last dictation into each box produced — the raw words and the
    // terse ones — and which of the two is in the box (`shown`). The swap pill
    // in the composer's row flips it; a send or a cancel forgets it.
    const DICT_SHOWN = Object.freeze(['tidy', 'raw']);
    const dictOf = target => D.dict[target] || null;
    function dictSet(target, rec) { if (rec) D.dict[target] = rec; else delete D.dict[target]; }
    const dictOther = rec => (rec.shown === 'tidy' ? 'raw' : 'tidy');
    const micHint = mode => MIC_HINT[mode] || '';
    // the mode as the composer of `target` sees it: '' everywhere but the one
    // composer the microphone is working for
    const micModeOf = target => (MIC.mode !== 'idle' && MIC.target === target ? MIC.mode : '');
    function micHtml(target) {
      const mode = micModeOf(target);
      const gone = MIC.avail === 'missing';
      const title = gone ? 'dictation is not set up on this computer — tap to see why'
        : mode === 'recording' ? 'tap to stop and transcribe'
        : mode ? micHint(mode) : 'tap to dictate — tap again to stop';
      const shown = MIC.avail === 'ready' || gone;
      return `<button class="mic${mode ? ' ' + mode : ''}${gone ? ' unavailable' : ''}" data-act="mic" data-target="${esc(target)}" type="button" aria-label="dictate" aria-pressed="${mode === 'recording'}" title="${title}"${shown ? '' : ' hidden'}>${MIC_SVG}</button>`;
    }
    // repaint just the mic buttons (and the hint beside the live one), so a
    // recording starting or stopping does not rebuild the whole drawer
    function paintMic() {
      if (!D.mounted) return;
      D.shadow.querySelectorAll('.composer').forEach(c => {
        const b = c.querySelector('button.mic');
        if (!b) return;
        const tmp = document.createElement('div');
        tmp.innerHTML = micHtml(b.getAttribute('data-target'));
        const fresh = tmp.firstChild;
        b.replaceWith(fresh);
        const mode = micModeOf(fresh.getAttribute('data-target'));
        c.classList.toggle('dictating', !!mode);
        // the swap pill beside it, in place: a composer under a caret is not
        // re-rendered (keepTyping), so the pill is painted the way the mic is
        const old = c.querySelector('.crow > .dictswap');
        if (old) old.remove();
        const sw = dictSwapHtml(fresh.getAttribute('data-target'));
        if (sw) { const t2 = document.createElement('div'); t2.innerHTML = sw; fresh.before(t2.firstChild); }
        const h = c.querySelector('.crow > .hint');
        if (h) {
          if (mode) { if (h.dataset.idle == null) h.dataset.idle = h.textContent; h.textContent = micHint(mode); }
          else if (h.dataset.idle != null) { h.textContent = h.dataset.idle; delete h.dataset.idle; }
        }
      });
    }
    // A page with no microphone API — plain http that is not localhost, or an
    // old browser — never shows the button, whatever the companion says.
    const micCapable = () => typeof navigator !== 'undefined' && !!navigator.mediaDevices
      && typeof navigator.mediaDevices.getUserMedia === 'function'
      && typeof MediaRecorder === 'function';
    function micStatus() {
      // mount() and open() both ask, and the first opening does both at once:
      // the second asker shares the first one's answer rather than reading
      // MIC.avail before it has arrived (a hotkey's dictate on a fresh page is
      // exactly that second asker)
      const now = Date.now();
      if (MIC.query && now - MIC.asked < 2000) return MIC.query;
      MIC.asked = now;
      MIC.query = (async () => {
        if (!micCapable()) { micAvailSet('unsupported'); return false; }
        try {
          const r = await cb('onTranscribeStatus')();
          if (r && r.ok) micAvailSet('ready');
          // an answer that says no (not an error reaching the companion)
          else if (r && r.unavailable) micAvailSet('missing', String(r.reason || ''));
        } catch (_) { /* no answer: stays as it was */ }
        return MIC.avail === 'ready';
      })();
      return MIC.query;
    }
    // The one way MIC.avail changes. Refuses an unnamed value and a move the
    // table does not allow; repaints when the answer changed.
    function micAvailSet(next, reason) {
      if (MIC_AVAILS.indexOf(next) < 0) return false;
      if (next === MIC.avail) {
        if (next !== 'missing' || (reason || '') === MIC.reason) return false;
      } else if (MIC_AVAIL_MOVES[MIC.avail].indexOf(next) < 0) return false;
      MIC.avail = next;
      MIC.reason = next === 'missing' ? (reason || '') : '';
      paintMic();
      return true;
    }
    const stopTracks = stream => {
      if (stream) for (const tr of stream.getTracks()) { try { tr.stop(); } catch (_) { /* gone */ } }
    };
    function micRelease() {
      clearTimeout(MIC.timer); MIC.timer = null;
      stopTracks(MIC.stream);
      MIC.stream = null; MIC.rec = null;
    }
    // The one way MIC.mode changes. Refuses a mode that is not named and a move
    // the table above does not allow, and says which (false) so a caller that
    // lost a race backs off instead of acting on a mode that is not there.
    function micSet(next, target) {
      if (MIC_MODES.indexOf(next) < 0) return false;
      if (MIC_MOVES[MIC.mode].indexOf(next) < 0) return false;
      MIC.mode = next;
      MIC.target = next === 'idle' ? null : (target === undefined ? MIC.target : target);
      paintMic();
      return true;
    }
    async function micStart(target) {
      if (!micSet('asking', target)) return;
      // where the words will go: the caret as it is at the tap (the mousedown
      // guard below keeps the box focused, so it is still meaningful)
      const box = composerBox(target);
      MIC.box = box || null;
      MIC.caret = box ? [box.selectionStart, box.selectionEnd] : null;
      let stream;
      // inside the tap itself: iPhone grants the microphone only to a gesture
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch (e) { if (micSet('idle')) note(target, micErrorText(e), true); return; }
      // the reader gave up while the prompt was up (Esc): this stream is
      // nobody's, so the microphone goes off at once
      if (MIC.mode !== 'asking') { stopTracks(stream); return; }
      const mime = pickAudioMime(MediaRecorder);
      let rec;
      try { rec = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream); }
      catch (_) {
        stopTracks(stream);
        micSet('idle');
        note(target, 'this browser cannot record audio', true); return;
      }
      Object.assign(MIC, { rec, stream, chunks: [], stop: 'keep' });
      rec.addEventListener('dataavailable', e => { if (e.data && e.data.size) MIC.chunks.push(e.data); });
      rec.addEventListener('stop', () => micFinish(target, rec, mime));
      rec.start();
      MIC.timer = setTimeout(() => micStop('keep'), MIC_MAX_MS);
      micSet('recording', target);
    }
    // Stop the recording, saying how (MIC_STOPS): keep the clip for the box,
    // drop it, or finish — land the words and send. Only from recording.
    function micStop(how = 'keep') {
      if (MIC_STOPS.indexOf(how) < 0) return false;
      if (MIC.mode !== 'recording' || !MIC.rec) return false;
      MIC.stop = how;
      micSet('stopping');
      try { MIC.rec.stop(); } catch (_) { micRelease(); micSet('idle'); }
      return true;
    }
    // Esc: throw away whatever the microphone is doing, if it is doing
    // anything that can be thrown away. True when it acted.
    function micCancel() {
      if (MIC.mode === 'asking') return micSet('idle');
      if (MIC.mode === 'recording') return micStop('drop');
      return false;
    }
    async function micFinish(target, rec, mime) {
      if (rec !== MIC.rec) return;
      // a recorder can also stop by itself (the microphone was unplugged):
      // that is a stop the reader did not ask for, and the clip is kept
      if (MIC.mode === 'recording') micSet('stopping');
      const chunks = MIC.chunks; MIC.chunks = [];
      const how = MIC.stop;
      micRelease();
      if (how === 'drop') { micSet('idle'); return; }
      // nothing heard, or nothing that could be heard: a finish adds nothing
      // (and says so by what it does), a keep says so in the note line
      const heardNothing = why => {
        micSet('idle');
        if (how === 'finish') finishBare(target); else note(target, why, true);
      };
      const type = (chunks[0] && chunks[0].type) || rec.mimeType || mime || 'audio/webm';
      const blob = new Blob(chunks, { type });
      if (!blob.size) { heardNothing('nothing was recorded'); return; }
      micSet('transcribing');
      let r;
      try { r = await cb('onTranscribe')({ audio_b64: await blobToBase64(blob), mime: blob.type || type }); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) { heardNothing((r && r.error) || 'transcription failed'); return; }
      const text = String(r.text || '').trim();
      if (!text) { heardNothing('no speech was heard'); return; }
      // the words have landed: a finish sends them, a keep leaves them to the
      // reader (who may swap the raw ones back first)
      const landed = () => { if (how === 'finish') doSend(target); };
      // A long dictation is handed to a bot to be made terse before it lands;
      // a short one is terse already. Whatever goes wrong on the way, the raw
      // words land: the reader never loses what they said.
      const words = text.split(/\s+/).length;
      if (words < TIDY_MIN_WORDS || !cb('onTidy') || !micSet('tidying', target)) {
        micSet('idle'); dictSet(target, null); micInsert(target, text); landed(); return;
      }
      let t;
      try { t = await cb('onTidy')({ target, text }); }
      catch (e) { t = { ok: false, error: String((e && e.message) || e) }; }
      micSet('idle');
      const tidy = t && t.ok !== false ? String(t.text || '').trim() : '';
      if (!tidy || tidy === text) {
        dictSet(target, null);
        micInsert(target, text);
        if (!tidy && t && t.error) note(target, `kept your words as spoken (${t.error})`, false);
        landed();
        return;
      }
      dictSet(target, { raw: text, tidy, shown: 'tidy' });
      micInsert(target, tidy);
      paintMic();   // the swap pill, beside the mic
      landed();
    }
    // A hotkey finish with nothing said. A new strikeout is filed as it is —
    // the red line has already said what it means. A new highlight that was
    // only ever going to carry the words is let go: a highlight with no
    // comment says nothing (the companion refuses one, and rightly). A reply
    // with nothing said is no reply.
    function finishBare(target) {
      if (target !== '__new__' || !D.pending) return;
      if (D.pending.mark === 'strike') { doSend(target); return; }
      cancelNew();
    }
    // The swap pill: the other version of the last dictation replaces the one
    // in the box, in place, and the pill names what it would put back.
    function dictSwap(target) {
      const rec = dictOf(target);
      if (!rec) return;
      harvestDrafts();
      const cur = rec[rec.shown], other = rec[dictOther(rec)];
      const draft = D.drafts[target] || '';
      const at = draft.indexOf(cur);
      // the shown version edited beyond recognition: the swap appends rather
      // than guessing at what to replace
      const next = at >= 0 ? draft.slice(0, at) + other + draft.slice(at + cur.length)
        : spliceDictation(draft, null, null, other).value;
      rec.shown = dictOther(rec);
      D.drafts[target] = next;
      const box = composerBox(target);
      if (box) {
        box.value = next;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        box.focus(); try { box.setSelectionRange(next.length, next.length); } catch (_) { /* not a textarea */ }
      }
      paintMic();
    }
    const dictSwapHtml = target => {
      const rec = dictOf(target);
      if (!rec) return '';
      const to = dictOther(rec);
      const n = rec.raw.split(/\s+/).length;
      return `<button class="dictswap" type="button" data-act="dict-swap" data-target="${esc(target)}"
        title="${to === 'raw' ? `Put back the ${n} words as you spoke them` : 'Put back the terse version'}">${to === 'raw' ? 'as spoken' : 'terse'}</button>`;
    };
    // Whether the focus is now somewhere other than this box's own composer
    // (its box, its mic, its Send) — in another box of the drawer, or on the
    // web page. Nothing focused at all is not moving on.
    function micMovedOn(box) {
      const here = D.shadow.activeElement;
      const comp = box.closest && box.closest('.composer');
      if (here) return !(comp ? comp.contains(here) : here === box);
      const doc = box.ownerDocument || document;
      const page = doc.activeElement;
      return !!page && page !== doc.body && page !== doc.documentElement && page !== D.host;
    }
    function micInsert(target, text) {
      const box = composerBox(target);
      if (!box) {
        // the composer is not on screen right now: the words join its draft
        D.drafts[target] = spliceDictation(D.drafts[target] || '', null, null, text).value;
        return;
      }
      // the same box as at the tap: its live caret. A box render() rebuilt in
      // the meantime carries the caret over only while it has the focus
      // (keepTyping); one that does not has lost it, so the words go at the end.
      const same = box === MIC.box || box === D.shadow.activeElement;
      const [a, b] = same ? [box.selectionStart, box.selectionEnd] : [null, null];
      const out = spliceDictation(box.value, a, b, text);
      // A reader who has moved on while the words were on their way (typing
      // in another box, clicking into the web page) keeps the focus where it
      // is: the words still go into this box, quietly.
      const movedOn = micMovedOn(box);
      box.value = out.value;
      D.drafts[target] = out.value;
      if (!movedOn) {
        box.focus();
        try { box.setSelectionRange(out.caret, out.caret); } catch (_) { /* not a textarea */ }
      }
      // the ordinary typing path: has-draft, the @-menu, the pill row
      box.dispatchEvent(new Event('input', { bubbles: true }));
      MIC.box = null; MIC.caret = null;
    }
    // A tap acts in two modes only: idle starts, recording stops. Asking,
    // stopping and transcribing are already on their way somewhere.
    function micTap(target) {
      // no model here: say so in place, never record
      if (MIC.avail === 'missing') { note(target, MIC.reason || MIC_MISSING_TEXT, true, true); return; }
      if (MIC.mode === 'idle') { micStart(target); return; }
      if (MIC.mode === 'recording') micStop('keep');
    }

    // "Add to my notes on this paper": in the box for a NEW comment, only when the companion says notes are available for this document. Its state is
    // the companion's remembered choice (docNotes.on), not a copy kept here. A comment addressed to an agent is never added, so while one is being
    // written the tick is greyed and the hint says why.
    function docTickHtml() {
      if (!docNotes || !docNotes.shown) return '';
      const toAgent = routeNow('__new__') !== 'none';
      const off = toAgent || docNotes.busy;
      return `<div class="dntick${toAgent ? ' toagent' : ''}"><label><input type="checkbox" data-act="doc-notes-add" data-target="__new__"${docNotes.on ? ' checked' : ''}${off ? ' disabled' : ''}> ${esc(DN.tickLabel(docNotes.model.kind))}</label>
        <span class="dnhint">${esc(DN.AGENT_HINT)}</span></div>`;
    }
    // "My notes: <title> — three entries", a link to the draft where the companion gives an address, Rename; and, in words, what is waiting or was not added.
    function docNotesHtml() {
      if (!docNotes || !docNotes.shown) return '';
      const n = docNotes.notes, m = docNotes.model;
      const href = /^https?:\/\//i.test(String(n.url || '')) ? n.url : '';
      const title = href ? `<a href="${esc(href)}" target="_blank" rel="noopener">${esc(n.title)}</a>` : esc(n.title);
      const line = docNotes.state === 'renaming'
        ? `<input class="dntitle" type="text" maxlength="120" value="${esc(m.draft)}" aria-label="title of my notes"> <button class="sdbtn" data-act="doc-notes-rename-go" type="button">Save</button> <button class="sdbtn" data-act="doc-notes-rename-no" type="button">Cancel</button>`
        : `<span class="dnlabel">My notes: </span>${title} <span class="dncount">— ${esc(DN.entriesText(n.entries))}</span> <button class="sdbtn" data-act="doc-notes-rename" type="button"${docNotes.busy ? ' disabled' : ''}>Rename</button>`;
      const say = [DN.pendingText(n.pending), DN.refusedText(n.refused, n.refused_why), docNotes.state === 'failed' ? m.error : ''].filter(Boolean);
      return `<div class="dnline" role="status">${line}${say.map(t => `<div class="dnsay">${esc(t)}</div>`).join('')}</div>`;
    }

    function composerHtml(target, label, extra, hint, pills) {
      const draft = D.drafts[target] || '';
      const busy = target === '__new__' && inFlight(target) ? ' disabled' : '';
      const dict = micModeOf(target);
      return `${lassoHtml(target)}<div class="composer${draft.trim() ? ' has-draft' : ''}${dict ? ' dictating' : ''}" data-target="${esc(target)}">
        ${pills ? routesHtml(target) : ''}
        <div class="mentions" role="listbox" aria-label="mentionable agents" hidden></div>
        <textarea rows="2" placeholder="${esc(label)}">${esc(draft)}</textarea>
        ${target === '__new__' ? docTickHtml() : ''}
        <div class="crow"><span class="hint">${esc(dict ? micHint(dict) : (hint || HINT))}</span>${dictSwapHtml(target)}${extra || ''}${micHtml(target)}<button class="send" data-act="send" data-target="${esc(target)}" type="button"${busy}>Send</button></div>
      </div>`;
    }

    // ---- the pill row -------------------------------------------------------
    // A thread's SETTLED address: who the reader last wrote to here. The rule is
    // the companion's (chat.stickyRoute) and this is the second copy of it —
    // deliberately, as normUrl and tagHue are duplicated across this boundary,
    // because the pill has to be lit before any round trip and a lit pill that
    // the server then disagreed with would be a lie. test/tags.test.mjs's
    // pattern applies: the copies are asserted against each other in the tests.
    //
    // Only the reader's own messages count (a bot writing "@codex, over to you"
    // is not an instruction from the reader), `tools` narration counts for
    // nothing, and a message says where it went either in its words or in the
    // `route` the companion stamped on it when a pill said it instead.
    //
    // Where a conversation with no address of its own STARTS. Everywhere in
    // Discuss that is Note — except page chat on a confirmed project artifact,
    // which is a council chat, and the council's rule is that plain text is
    // the room's (server.mjs untaggedGoesToAll). The pill has to say so or it
    // lies about the very message it sits under.
    // (2026-11-06) …and page chat, on EVERY page, starts at All: it has no
    // Note to start at. The library is a page chat on the wire and counts too.
    // hoisted: msgsHtml (above) asks it too, and may run before this line has
    function isChatTarget(target) { return target === PAGE_TARGET || target === LIBRARY_TARGET; }
    function defaultRouteOf(target) {
      return isChatTarget(target) ? 'all' : 'none';
    }
    // Page chat cannot be aimed at nobody: a remembered Note (a pick from
    // before Note left the row, or an old message stamped with no route) is
    // read as the default, All.
    const chatRoute = (target, r) => (r === 'none' && isChatTarget(target)) ? 'all' : r;
    function stickyRouteOf(target) {
      const msgs = realMsgs(target);
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m || m.kind === 'tools' || isBot(m.author)) continue;
        return chatRoute(target, routeWordOf(m.text) || String(m.route || '').trim().replace(/^@/, '')
          || defaultRouteOf(target));
      }
      return defaultRouteOf(target);
    }
    // What the NEXT message in this composer will do: the pill the reader
    // clicked, else the thread's sticky address — overruled live by a tag
    // actually typed into the box, because that is the message that will be
    // sent and the row must not claim otherwise while it is being written.
    function routeNow(target) {
      const typed = routeWordOf(D.drafts[target] || '');
      if (typed) return typed;
      return chatRoute(target, D.routes[target]) || stickyRouteOf(target);
    }
    function routesHtml(target) {
      const now = routeNow(target);
      const pills = (isChatTarget(target) ? [] : ['none']).concat(agentRoster(), ['all']);
      return `<div class="routes" role="group" aria-label="who this message is for">`
        + pills.map(h => `<button class="rpill${h === now ? ' on' : ''}" type="button"
            data-act="route" data-target="${esc(target)}" data-route="${esc(h)}"
            aria-pressed="${h === now}" title="${esc(routeTip(h))}">${esc(routeLabel(h))}</button>`).join('')
        + `</div>`;
    }
    // Typing "@codex" into the box must light Codex the moment it is typed —
    // the row is a promise about the next send, and a stale promise beside a
    // half-typed tag is exactly the confusion the pills exist to end. Repainted
    // in place rather than through render(), because re-rendering a composer
    // under a caret is how you lose the caret.
    function syncRoutes(ta) {
      const box = ta && ta.closest && ta.closest('.composer');
      const row = box && box.querySelector('.routes');
      if (!row) return;
      const target = box.getAttribute('data-target');
      const typed = routeWordOf(ta.value);
      const now = typed || chatRoute(target, D.routes[target]) || stickyRouteOf(target);
      row.querySelectorAll('.rpill').forEach(b => {
        const on = b.dataset.route === now;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      // …and the notes tick: a comment for an agent is never added, so it is greyed while one is being written
      const tick = box.querySelector('.dntick');
      if (tick) {
        tick.classList.toggle('toagent', now !== 'none');
        const cbx = tick.querySelector('input');
        if (cbx) cbx.disabled = now !== 'none' || (docNotes && docNotes.busy);
      }
    }

    // Clicking a pill is not a send: it sets where the next message goes and
    // repaints the row, leaving the draft (and the caret) exactly where it was.
    function pickRoute(target, route) {
      if (!target || !route) return;
      harvestDrafts();
      D.routes[target] = chatRoute(target, route);
      render();
      const box = composerBox(target);
      if (box) box.focus();
    }

    // ---- the @-menu ---------------------------------------------------------
    // Typing "@" in any composer opens a short list of who can be summoned.
    // The list is whatever the companion has told us about (the same agent
    // data the gear popover reads) plus @all — nothing about claude or codex
    // is written into this file's behaviour. Everything about it is optional:
    // no match closes it, Esc closes it, and a literal "@" in prose is left
    // completely alone (see MENTION_OPENER).
    function agentRoster() {
      const m = D.models || {};
      const keys = o => (o && typeof o === 'object' ? Object.keys(o) : []);
      const seen = [];
      for (const list of [keys(m.current), keys(m.status), keys(m.effort && m.effort.current)]) {
        for (const a of list) {
          if (a && a !== 'auto_relay' && seen.indexOf(a) === -1) seen.push(a);
        }
      }
      // a companion that has not spoken yet still has to offer something: the
      // agents this build ships logomarks for, in the order it draws them
      const roster = seen.length ? seen : Object.keys(MARKS);
      return roster.slice().sort((a, b) => AGENT_ORDER.indexOf(a) - AGENT_ORDER.indexOf(b));
    }

    // @all has no logomark of its own, so it wears the braid: three strands,
    // which is exactly what it means.
    const mentionMark = h => (MARKS[h]
      ? `<span class="mmark" style="color:var(--${h})">${MARKS[h]}</span>`
      : `<span class="mmark">${BRAID_SVG}</span>`);

    // …and the @-menu belongs to whichever copy of the composer the reader is
    // typing in — see scopeFor, further down, for why there can be two
    function menuFor(target) {
      return D.mounted &&
        scopeFor(target).querySelector('.composer[data-target="' + cssq(target) + '"] .mentions');
    }

    function closeMention() {
      if (D.mounted) {
        D.shadow.querySelectorAll('.mentions').forEach(m => { m.hidden = true; m.innerHTML = ''; });
      }
      D.mention = null;
    }

    function paintMention() {
      const m = D.mention;
      const menu = m && menuFor(m.target);
      if (!menu) return;
      menu.innerHTML = m.items.map((h, i) => m.slash
        ? `<button class="mrow${i === m.index ? ' on' : ''}" type="button" role="option"
           aria-selected="${i === m.index}" data-act="mention" data-handle="${esc(h)}"
           data-target="${esc(m.target)}"><span class="mname">/${esc(h)}</span> <span class="mhint">${esc((slashList(D.commands).find(c => c.cmd === h) || {}).hint || '')}</span></button>`
        : `<button class="mrow${i === m.index ? ' on' : ''}" type="button" role="option"
           aria-selected="${i === m.index}" data-act="mention" data-handle="${esc(h)}"
           data-target="${esc(m.target)}">${mentionMark(h)}<span class="mname">@${esc(h)}</span>${mentionHint(h, D.commands) ? ` <span class="mhint">${esc(mentionHint(h, D.commands))}</span>` : ''}</button>`).join('');
      menu.hidden = false;
    }

    // Recompute from the box itself: what is typed and where the caret is are
    // the only inputs, so this is safe to call from input, keyup and click.
    function syncMention(ta) {
      const box = ta && ta.closest && ta.closest('.composer');
      if (!box) return closeMention();
      const target = box.getAttribute('data-target');
      let tok = mentionToken(ta.value, ta.selectionStart);
      let items = tok ? mentionCandidates(agentRoster(), tok.query) : [];
      let slash = false;
      if (!tok) {
        // "/la…" at the start of the box: the same menu offers the commands
        tok = slashToken(ta.value, ta.selectionStart);
        // a command already typed in full needs no menu: Enter then sends it
        // (so "/help" + Enter opens the popup at once, as in the council)
        items = tok ? slashCandidates(tok.query, D.commands).map(c => c.cmd)
          .filter(c => c !== tok.query.toLowerCase()) : [];
        slash = !!tok;
      }
      // nothing matches what is being typed: the menu goes away and the typing
      // carries on untouched — never a swallowed keystroke
      if (!tok || !items.length) return closeMention();
      const same = D.mention && D.mention.target === target &&
        D.mention.items.join(',') === items.join(',');
      const index = same ? Math.min(D.mention.index, items.length - 1) : 0;
      D.mention = { target, start: tok.start, end: tok.end, caret: tok.end, items, index, slash };
      paintMention();
    }

    // A new line at the caret, the way typing makes one: through the editing
    // command where the browser offers it (so ⌘Z undoes it), else by hand,
    // with the input event the draft and the box's height listen for.
    function newLineIn(ta) {
      const len = ta.value.length;
      let done = false;
      try { ta.focus(); done = !!document.execCommand && document.execCommand('insertText', false, '\n'); } catch (_) { done = false; }
      if (done && ta.value.length > len) return;
      const a = ta.selectionStart, b = ta.selectionEnd;
      ta.setRangeText('\n', a, b, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    }

    // Completing writes "@handle " — with the trailing space, because the
    // mention is finished and the sentence goes on.
    function insertMention(handle) {
      const m = D.mention;
      if (!m || !handle) return closeMention();
      const ta = composerBox(m.target);
      if (!ta) return closeMention();
      const v = ta.value;
      const ins = (m.slash ? '/' : '@') + handle + ' ';
      const before = v.slice(0, m.start);
      ta.value = before + ins + v.slice(m.end);
      const caret = before.length + ins.length;
      D.drafts[m.target] = ta.value;
      closeMention();
      ta.focus();
      ta.setSelectionRange(caret, caret);
    }

    // render() rebuilds the composer, so an open menu has to be put back.
    // Only ever while the menu was already open. The box's focus and caret
    // are NOT put back here: keepTyping does that for every box, menu or no
    // menu, from the live selection — one path, not two.
    function restoreMention() {
      const m = D.mention;
      if (!m) return;
      const ta = composerBox(m.target);
      if (!ta) { D.mention = null; return; }
      paintMention();
    }

    // ---- the outbox: messages sent but not yet confirmed -------------------
    // Rendered as ordinary messages so the thread reads in the order it was
    // written, dimmed with a spinner while the POST is out, and turned into a
    // retry/discard row if it fails. Everything here is per-target.
    const SENDING_TEXT = 'reaching botference…';
    const SEND_FAIL = 'couldn’t reach the companion';
    let outSeq = 0;

    const outboxFor = t => D.outbox[t] || [];
    const inFlight = t => outboxFor(t).some(e => e.state === 'sending');
    // Where the settled messages of ANY conversation live: the page chat, one
    // comment thread, or the library. Everything in here is keyed by target and
    // three different places used to fork on `target === PAGE_TARGET`; this is
    // that fork, once. `create` is for the one caller that appends.
    function msgListFor(target, create) {
      if (target === LIBRARY_TARGET) {
        const lib = D.library.page;
        if (!lib) return null;
        return lib.page_chat || (create ? (lib.page_chat = []) : null);
      }
      if (!D.page) return null;
      if (target === PAGE_TARGET) return D.page.page_chat || (create ? (D.page.page_chat = []) : null);
      const t = (D.page.threads || []).find(x => x.id === target);
      return (t && t.msgs) || null;
    }
    function realMsgs(target) {
      return msgListFor(target) || [];
    }
    // How many human messages with exactly this text the record already holds.
    // The pending copy is hidden as soon as that count passes the number it was
    // created with — which is how the same message never appears twice even
    // though the record can be updated (setPage, a `page` refetch, another tab)
    // BEFORE the POST that carried it resolves here.
    function countSame(target, text) {
      const t = String(text == null ? '' : text).trim();
      let n = 0;
      for (const m of realMsgs(target)) {
        if (m && !isBot(m.author) && String(m.text == null ? '' : m.text).trim() === t) n++;
      }
      return n;
    }
    function outboxVisible(target) {
      return outboxFor(target).filter(e =>
        e.state === 'failed' || countSame(target, e.text) <= e.seen);
    }
    // One pending message. Split out of outboxHtml so the bubble can lay the
    // same blocks out one at a time (its stack counts cards, and a single
    // joined string is not a number) — the two callers must never be able to
    // draw a sending message differently.
    function outboxEntryHtml(target, e) {
      const author = D.author || opts.author || 'you';
      {
        const failed = e.state === 'failed';
        const state = failed
          ? `<div class="sendstate err"><span class="stext">${esc(e.error || SEND_FAIL)}</span>` +
            `<button class="rebtn retry" data-act="send-retry" data-target="${esc(target)}" data-out="${esc(e.id)}" type="button" title="send it again">↻ retry</button>` +
            `<button class="rebtn discard" data-act="send-discard" data-target="${esc(target)}" data-out="${esc(e.id)}" type="button" title="put it back in the box" aria-label="discard">✕</button></div>`
          : `<div class="sendstate"><span class="spin">◐</span><span class="stext">${esc(SENDING_TEXT)}</span></div>`;
        // rendered exactly like the settled message it is about to become, so
        // nothing reflows or reformats under the reader when it lands
        return `<div class="reply mine sending${failed ? ' failed' : ''}" data-out="${esc(e.id)}" style="--author:${MY_COLOR}">
          <span class="who"><span class="author">${esc(author)}</span><span class="when">now</span></span>
          <div class="ctext md" data-md="${esc(mdSlot(e.text))}"></div>${state}</div>`;
      }
    }
    function outboxHtml(target) {
      return outboxVisible(target).map(e => outboxEntryHtml(target, e)).join('');
    }

    const isResolved = isResolvedThread;
    // The middle state. A bot has replied into this thread since the reader
    // last wrote in it, so it is waiting on the READER now, not on the bots —
    // "ready for review", never "resolved": closing the reader's question is
    // the reader's click and nothing else's.
    const isAddressed = t => threadStage(t) === 'ready';
    // `extra` rides INSIDE the quote, flowing after the closing curly quote the
    // way the orphan badge always has — a badge in the row beside it would take
    // a flex share and squeeze a three-line quote down to a column.
    // A STRUCK thread's quote is struck in the card too, and says so. The page
    // and the margin have to agree about what was done to the passage — a card
    // that quoted a deletion as if it were a highlight would leave the reader
    // wondering which of the two they were looking at.
    const isStruck = t => threadMark(t) === 'strike';
    const strikeBadge = t => (isStruck(t)
      ? `<span class="badge strike-badge" title="${esc('this passage is struck through — a suggested deletion')}">${
        (t.msgs || []).some(m => m && m.kind !== 'tools' && String(m.text || '').trim())
          ? 'struck' : 'suggested deletion'}</span>`
      : '');
    // …drawn under the quote, in the register of the provenance lines below it:
    // one grey line, no control, no colour of its own.
    const whereHtml = t => {
      const w = whereText(t);
      return w ? `<div class="where" title="${esc('where this passage is in the document')}">${esc(w)}</div>` : '';
    };
    // …and, on a Blygger post, the one thing about a highlight the reader
    // would otherwise only learn from the export: its words are not word for
    // word in the post (it ran into a caption, a footnote marker, a button),
    // so it will be exported as an ordinary quote rather than a quote by
    // reference that the publisher's build would reject. The companion
    // checked it when it was made (blyg.mjs checkPassage) and found the
    // nearest exact passage when there is one; this only reports it. The
    // same quiet line as `where`, because it is the same kind of thing.
    const blygPassageHtml = t => {
      const b = t && t.blyg;
      if (!b || b.status !== 'blyg' || !b.passage || b.passage.match !== false) return '';
      const near = String(b.passage.nearest || '');
      return `<div class="where blygmiss" title="${esc('Blygger checks a quoted passage word for word against the post; this one would not pass, so the export writes it as an ordinary quote')}">`
        + `not word for word in v${esc(String(b.version))} of the post — exports as an ordinary quote`
        + (near ? `; nearest exact passage: “${esc(near.length > 160 ? near.slice(0, 157) + '…' : near)}”` : '')
        + '</div>';
    };
    const quoteHtml = (t, orph, extra) =>
      `<div class="quote${isStruck(t) ? ' struck' : ''}" data-act="jump" data-target="${esc(t.id)}" title="${orph ? 'the anchor text is gone from this page' : (isStruck(t) ? 'scroll to this strikeout' : 'scroll to this highlight')}">“${esc(t.quote)}”${strikeBadge(t)}${orph ? '<span class="badge orphan-badge">orphaned</span>' : ''}${extra || ''}</div>`;

    // The resolve control. One click, no confirm, no menu, no dialog: the
    // reader is triaging a page with forty threads on it and the whole value
    // of this is that the list shrinks as fast as they can click. Reopen IS
    // the undo, and it is one click too — so there is nothing to confirm.
    //
    // Quiet on purpose: a ✓ at the same weight and opacity as the ✕ beside it,
    // showing on hover like every other per-row control, because a control
    // that shouted would add its own clutter to the very rows it exists to
    // clear away.
    const resolveBtn = t => (threadReq(t.id) === 'resolving'
      ? `<span class="rebtn thr-res busy" aria-hidden="true">◌</span>`
      : `<button class="rebtn thr-res" data-act="resolve" data-target="${esc(t.id)}" type="button" title="resolve — it files itself below and the highlight turns green" aria-label="resolve this thread">✓</button>`);
    const reopenBtn = t => (threadReq(t.id) === 'resolving'
      ? `<span class="rebtn thr-res busy" aria-hidden="true">◌</span>`
      : `<button class="rebtn thr-reopen" data-act="reopen" data-target="${esc(t.id)}" type="button" title="reopen — back to the list, highlight back to yellow" aria-label="reopen this thread">↺</button>`);
    // …and the same undo one rung lower: "not done" takes a thread OUT of
    // Ready for review and back into the open list. It sits beside the ✓ and
    // not instead of it — the reader may agree (✓, which files it) or disagree
    // (↺, which puts it back in the queue), and both are one click.
    const notDoneBtn = t => (threadReq(t.id) === 'addressing'
      ? `<span class="rebtn thr-res busy" aria-hidden="true">◌</span>`
      : `<button class="rebtn thr-notdone" data-act="not-done" data-target="${esc(t.id)}" type="button" title="not done — back to the open list, highlight back to yellow" aria-label="put this thread back in the open list">↺</button>`);

    // ---- highlight ⇄ strikethrough, after the fact -------------------------
    //
    // THE REPORT. A passage was highlighted, discussed, and the discussion
    // concluded it should come out — and there was no way to say so. The two
    // tools were a choice made at the moment of selection and never again, so
    // the only route to the red line was to delete the thread and draw the
    // strikeout over the passage a second time, losing the argument that
    // reached the decision.
    //
    // It rides the card head beside resolve and delete, because it is the same
    // kind of thing: a one-click statement about this thread, shown on hover,
    // with the undo one click away. The glyph is the letter with a line through
    // it — the strikethrough button out of every editor there has ever been —
    // and it sits in the strike's own red so it is never mistaken for the ✓.
    //
    // OWNER-ONLY, and only where a strikeout MEANS something: the adapter's
    // `strike` capability, which is to say a PDF. The companion refuses the same
    // request from the same two directions (server.mjs /mark), so this is the
    // affordance and not the rule.
    //
    // THE REVERSE IS QUIETER. Both directions have to exist — the field flips
    // both ways and a misclick must be undoable — but they are not the same
    // weight of decision. Striking a passage is a statement about the document;
    // un-striking it is a correction, and it is drawn as one: no red, half the
    // opacity, and the same glyph without its line.
    const canMark = t => CAPS.strike && D.owner && !isResolved(t);
    const markBtn = t => {
      if (!canMark(t)) return '';
      if (threadReq(t.id) === 'marking') return `<span class="rebtn thr-mark busy" aria-hidden="true">◌</span>`;
      return isStruck(t)
        ? `<button class="rebtn thr-mark back" data-act="set-mark" data-target="${esc(t.id)}" data-mark="highlight" type="button" title="back to an ordinary highlight — the line comes off the passage" aria-label="back to a highlight">S</button>`
        // the line through the glyph is CSS and not a combining character:
        // U+0336 lands wherever the rendering font feels like putting it, and
        // in the drawer's own face it does not land at all
        : `<button class="rebtn thr-mark" data-act="set-mark" data-target="${esc(t.id)}" data-mark="strike" type="button" title="strike this passage through — a suggested deletion, in your name" aria-label="convert to a strikethrough">S</button>`;
    };

    // ---- make a question of this ------------------------------------------
    //
    // THE REPORT, in the reader's own words: "while I'm reading and chatting
    // with the bots I want a small button — this is interesting, make a
    // question of it." Everything about this control follows from that
    // sentence. It is small, it is where the reading is, and pressing it is
    // the END of the reader's involvement: a bot writes the card, the vault
    // schedules it, and the next they see of it is the quiz asking.
    //
    // It sits in the card head beside the ✓, the S̶ and the ✕ because it is the
    // same kind of thing — a one-click statement about this thread, shown on
    // hover. The glyph is a question mark, which needs no caption.
    //
    // Owner-only (it spends the owner's agents and fills the owner's own
    // memory), and not on a FILED thread: a thread the reader has closed is an
    // argument that is over, and the passage is still there to be selected if
    // they want a question out of it after all.
    const canQuestion = t => D.owner && !isResolved(t);
    const questionBtn = t => {
      if (!canQuestion(t)) return '';
      if (D.questions.busy === t.id) return `<span class="rebtn thr-q busy" aria-hidden="true">◌</span>`;
      return `<button class="rebtn thr-q" data-act="make-q" data-target="${esc(t.id)}" type="button"`
        + ` title="make a question of this — it goes in the vault and comes back in the quiz"`
        + ` aria-label="make a revision question from this thread">?</button>`;
    };

    // ---- before → after, when a bot's change rewrote the passage -----------
    //
    // A change that rewrites the quoted passage ORPHANS the highlight: the
    // thread still carries the old wording, the page no longer contains it,
    // and the reader is left re-reading the draft to find out what replaced
    // it. The bots are asked (bridge-system-prompt rule 5) to quote the new
    // wording back — "this passage now reads: “…”" — and that one line is
    // enough to draw the difference here, with no new data and nothing
    // server-side.
    //
    // Only on a READY thread, only from a BOT's message, and only on that
    // explicit phrasing. A loose "quoted string in a reply" rule would draw a
    // diff every time an agent quoted the reader back at themselves.
    // The parse itself lives in anchor.js, beside the LOCATING it also feeds:
    // the same sentence that draws this diff is what moves the highlight onto
    // the rewritten passage, and two copies of the rule could drift into a
    // card that draws a change the page does not show (or the reverse).
    const NOW_READS = /\b(?:(?:now reads|reads now|now says|new wording(?: is)?)\b\s*[:—-]?|(?:reworded|rewritten|rewrote)\b[^"“\n]{0,80}[:—-]|(?:changed|updated)(?: it)? to\b\s*[:—-]?)\s*[“"']([\s\S]{4,400}?)[”"']/i;
    const ANCH = (typeof BFPAnchor !== 'undefined' && BFPAnchor) ? BFPAnchor : null;
    const newWordingOf = t => {
      if (ANCH && ANCH.newWording) return ANCH.newWording(t);
      const msgs = (t && t.msgs) || [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i];
        if (!m || m.kind === 'tools' || !isBot(m.author)) continue;
        const hit = NOW_READS.exec(String(m.text || ''));
        return hit ? hit[1].trim() : '';   // the LAST bot word on it, or nothing
      }
      return '';
    };
    // (wordDiff and its tokenizer live at module scope now, beside scanMath:
    // a formula or a picture is ONE token, and the node tests drive it.)
    // The same suggested-edit idiom the review engine uses: struck-through
    // where words left, the accepted tint where they arrived. On any doubt —
    // no shared words, a passage too long to diff — the two are simply stacked
    // and labelled, which says the same thing and can never mislead.
    function rewriteHtml(t) {
      // Normally the "now" half is what a bot SAID the passage now reads: the
      // thread was anchored to the old wording and the sentence is the only
      // thing that knows where the change landed.
      //
      // A thread the companion's turn-end diff wrote (`auto`) inherits none of
      // that and needs none of it: there was no comment at that passage, so no
      // bot ever narrated it — the thread was BORN anchored to the new wording,
      // with `prior_quote` carrying what it replaced. So the quote itself is
      // the "now", and the card draws the same before→after the page is already
      // drawing. (An auto-thread on an INSERTION has no prior_quote, `was`
      // falls back to the quote, and the guard below correctly draws nothing:
      // text that arrived where there was none has no before half.)
      // A DELETION is not a rewrite and must not be drawn as one. There is no
      // "now" wording — the passage is gone, and the quote the thread carries
      // is the surviving paragraph it was re-anchored to so the comment has
      // somewhere to stand. Word-diffing "the sentence that left" against "the
      // paragraph that outlived it" would render as an edit that never
      // happened, so the card says the plain thing instead.
      // AN INSERTION is not a rewrite either: words arrived where there were
      // none, so there is no "was" to diff against. Said as what it is — and,
      // when the reader's own comment was moved onto the new words, where that
      // comment used to stand.
      if (isInsertionThread(t)) {
        const added = String(t.quote || '').trim();
        if (!added) return '';
        const from = String(t.adopted_from || '').trim();
        return `<div class="wasnow" data-inserted="1">`
          + `<span class="wnhead">this passage was added</span>`
          + `<div class="wndiff"><ins>${esc(added)}</ins></div>`
          + (from ? `<div class="wnstack"><div class="wnrow"><span class="wnlab">your comment was on</span>`
            + `<span class="wnval">${esc(from)}</span></div></div>` : '')
          + `</div>`;
      }
      if (t.deleted_passage) {
        const gone = String(t.prior_quote || '').trim();
        if (!gone) return '';
        return `<div class="wasnow" data-deleted="1">`
          + `<span class="wnhead">this passage was deleted</span>`
          + `<div class="wnstack"><div class="wnrow"><span class="wnlab">gone</span>`
          + `<span class="wnval"><del>${esc(gone)}</del></span></div>`
          + `<div class="wnrow"><span class="wnlab">now on</span>`
          + `<span class="wnval">${esc(String(t.quote || ''))}</span></div></div></div>`;
      }
      // A thread the turn-end diff HEALED (`healed_at`) is in the same position
      // an auto-thread is: nobody narrated the change, so there is no sentence
      // to parse — the quote it now carries IS the new wording, because the
      // diff put it there out of the file's own bytes.
      const now = newWordingOf(t) || (t.auto || t.healed_at ? String(t.quote || '') : '');
      if (!now) return '';
      // `prior_quote` is the wording the thread was ANCHORED to before the
      // page re-anchored it onto the rewrite. Once that has happened `quote`
      // IS the new wording, and diffing it against itself would draw nothing —
      // so the original is what the "was" half reads from wherever it exists.
      const was = String(t.prior_quote || t.quote || '');
      if (!was.trim() || was.trim() === now.trim()) return '';
      const ops = wordDiff(was, now);
      const body = ops
        ? `<div class="wndiff">${ops.map(o => o.t === '=' ? esc(o.s)
            : o.t === '-' ? `<del>${esc(o.s)}</del>` : `<ins>${esc(o.s)}</ins>`).join(' ')}</div>`
        : `<div class="wnstack"><div class="wnrow"><span class="wnlab">was</span><span class="wnval">${esc(was)}</span></div>`
          + `<div class="wnrow"><span class="wnlab">now</span><span class="wnval">${esc(now)}</span></div></div>`;
      return `<div class="wasnow"${ops ? '' : ' data-stacked="1"'}>`
        + `<span class="wnhead">the passage was rewritten</span>${body}</div>`;
    }

    // WHERE A STRIKEOUT CAME FROM, while the place it came from still exists.
    //
    // The discussion's chip already points forward — "Struck through, in your
    // name · view" — and this is the same link read the other way. It matters
    // because the minted card is deliberately EMPTY of the argument that
    // produced it (that is the whole feature: the co-author gets a red line and
    // one sentence, not a transcript), and a reader looking at a bare note four
    // days later has otherwise no way back to the reasoning, or to the thread
    // where a better note would be written.
    //
    // Rendered only while the origin is still on the record. `from_thread` is a
    // SOFT link by design: the reader's next act is usually to delete the
    // discussion, and a dangling id must read as "this strikeout stands alone",
    // never as a broken link and never as an error. A RESOLVED discussion is
    // still a discussion — it is filed in the archive below, the jump still
    // finds it, and the link stays exactly as it is.
    function fromDiscussionHtml(t) {
      if (!isStruck(t) || !t.from_thread) return '';
      const threads = (D.page && D.page.threads) || [];
      const src = threads.find(x => x && x.id === t.from_thread);
      if (!src) return '';
      return `<div class="fromdisc">
        <span>from a discussion${t.updated ? ', its note rewritten since' : ''}</span>
        <button class="rebtn" type="button" data-act="strike-view"
          data-target="${esc(src.id)}" title="go to the conversation this was decided in">view</button>
      </div>`;
    }

    // A REPLY WRITTEN IN THE OWNER'S HOSTED HUB (the hub link, hub-link.mjs): the companion marks the thread `via: 'hub-link'`.
    // One quiet line, a label and nothing more.
    function fromHubHtml(t) {
      return t && t.via === 'hub-link' ? '<div class="fromdisc fromhub"><span>from your Hub</span></div>' : '';
    }

    // A CHANGE AND THE CONVERSATION IT CAME OUT OF. The companion's turn-end
    // diff (collateral.mjs) writes a thread at every passage a turn changed that
    // no comment stood on — and since 2026-11-06 it records WHICH conversation
    // the turn was answering (`origin_thread`, or `origin: 'page'`). Without
    // the link the reader saw a stranger's note, "changed while answering a
    // comment elsewhere", for the very sentence they had asked for. So the
    // change names its conversation, with the jump to it…
    function originHtml(t) {
      if (!t || !t.auto) return '';
      if (t.origin === 'page') {
        return `<div class="fromdisc fromchange"><span>made in answer to the page chat</span></div>`;
      }
      if (!t.origin_thread) return '';
      const threads = (D.page && D.page.threads) || [];
      const src = threads.find(x => x && x.id === t.origin_thread);
      if (!src) return '';
      const q = String(src.quote || '');
      return `<div class="fromdisc fromchange">
        <span>in answer to the comment on “${esc(q.length > 60 ? q.slice(0, 60) + '…' : q)}”</span>
        <button class="rebtn" type="button" data-act="strike-view"
          data-target="${esc(src.id)}" title="go to the conversation this change was made in">view</button>
      </div>`;
    }
    // …and the conversation names its changes, numbered in document order like
    // a discussion's strikeouts, so the reader asking for a sentence can get
    // from their comment to the sentence wherever it landed.
    function changesHtml(t) {
      const threads = (D.page && D.page.threads) || [];
      const kids = threads.filter(x => x && x.auto && x.origin_thread === t.id && x.id !== t.id);
      if (!kids.length) return '';
      const links = kids.map((x, i) => `<button class="rebtn" type="button" data-act="strike-view"
        data-target="${esc(x.id)}" title="${esc('“' + String(x.quote || '').slice(0, 80) + '”')}"
        >${kids.length === 1 ? 'view' : String(i + 1)}</button>`).join('<span class="broodsep">·</span>');
      return `<div class="fromdisc brood fromchange">
        <span>${kids.length === 1 ? 'the bots changed the page for this' : `the bots changed the page for this — ${kids.length} places`}</span>
        ${links}
      </div>`;
    }

    // …and the SAME LINK READ DOWNWARDS: what this discussion struck out.
    //
    // A thread may now mint several cards — one discussion routinely concludes
    // that two or three separate places have to change — so a single "view"
    // would be a link to whichever one happened to come first. The brood is
    // numbered instead, in the order the marks sit in the document, and each
    // number is the jump to that card. Derived from the record (`from_thread`),
    // like everything else here, so it survives a reload, another tab, and a
    // card that has since been adopted by a different discussion.
    function broodHtml(t) {
      const threads = (D.page && D.page.threads) || [];
      const brood = threads.filter(x => x && isStruck(x) && x.from_thread === t.id && x.id !== t.id);
      if (!brood.length) return '';
      const links = brood.map((x, i) => `<button class="rebtn" type="button" data-act="strike-view"
        data-target="${esc(x.id)}" title="${esc('“' + String(x.quote || '').slice(0, 80) + '”')}"
        >${brood.length === 1 ? 'view' : String(i + 1)}</button>`).join('<span class="broodsep">·</span>');
      return `<div class="fromdisc brood">
        <span>${brood.length === 1 ? 'struck through here' : `struck through here — ${brood.length} changes`}</span>
        ${links}
      </div>`;
    }

    // WHAT THIS THREAD PUT IN THE VAULT, if anything.
    //
    // The other direction of the link the quiz draws back to here, and the
    // same idiom as a strikeout's "from a discussion · view": one grey line,
    // no colour of its own, a single word to press. It matters because filing
    // a question is the one act in this drawer that leaves NOTHING on the page
    // — no highlight, no mark, deliberately (a question is a note in the
    // reader's own memory, not a property of the document) — so without this
    // line a reader has no way at all to tell a thread they made a question of
    // from one they meant to and never did.
    //
    // Read off the vault (refreshDue), never off the thread: the card is the
    // record, the reader can delete it from the quiz, and this line has to go
    // when they do. Owner-only, like everything else about the vault.
    function memoryLineHtml(t) {
      const n = Number(D.questions.threads && D.questions.threads[t.id]) || 0;
      if (!D.owner || !n) return '';
      return `<div class="fromdisc frommem">
        <span>filed as ${n === 1 ? 'a memory' : `${n} memories`}</span>
        <button class="rebtn" type="button" data-act="mem-open" data-target="${esc(t.id)}"
          title="open Memorize — this is where the question comes back">view</button>
      </div>`;
    }

    function cardHtml(t) {
      const orph = threadStatus(t, D.orphans[t.id]).orphaned;
      const author = threadAuthor(t);
      const ready = isAddressed(t);
      const cls = ['card', ready ? 'ready' : '', orph ? 'orphaned' : '',
        D.focused === t.id ? 'focused' : '', turnBusy(t.id) ? 'working' : '',
        // a strikeout that has just been minted out of a discussion says so for
        // a few seconds (ARRIVED_MS) and then reads like any other card
        D.strikes.arrived[t.id] ? 'arrived' : ''].filter(Boolean).join(' ');
      const msgs = msgsHtml(t.id, t.msgs);
      // one-step inline confirm — never a browser confirm() dialog, which the
      // page's own modals and focus traps would fight with
      const head = D.confirm === t.id
        ? `<div class="confirm">delete thread?
             <button class="rebtn yes" data-act="del-thread-yes" data-target="${esc(t.id)}" type="button">yes</button>
             <button class="rebtn" data-act="del-thread-no" type="button">no</button></div>`
        : `${pubBtn(t)}${questionBtn(t)}${markBtn(t)}${resolveBtn(t)}${ready ? notDoneBtn(t) : ''}<button class="rebtn thr-del" data-act="del-thread" data-target="${esc(t.id)}" type="button" title="delete this thread" aria-label="delete thread">✕</button>`;
      // The badge says WHICH bot claimed it and leaves the verdict to the
      // reader — "ready for review", never "done". It rides the quote row, the
      // one line of the card that is always visible however long the thread.
      const badge = ready
        ? `<span class="badge ready-badge" title="${esc((t.addressed_by ? t.addressed_by + ' has' : 'a bot has')
            + ' replied here since you last wrote — resolving is still your click')}">ready for review</span>`
        : '';
      return `<div class="${cls}" data-thread="${esc(t.id)}" style="--author:${speakerColor(author)}">
        ${heldHtml(t)}
        <div class="chead">
          ${orderControls(t)}${quoteHtml(t, orph, badge)}
          ${head}
        </div>
        ${pubLine(t)}
        ${whereHtml(t)}${blygPassageHtml(t)}
        ${fromDiscussionHtml(t)}${fromHubHtml(t)}
        ${broodHtml(t)}
        ${originHtml(t)}
        ${changesHtml(t)}
        ${memoryLineHtml(t)}
        ${ready ? rewriteHtml(t) : ''}
        <div class="thread">${msgs}${outboxHtml(t.id)}${streamsHtml(t.id)}</div>
        ${statusHtml(t.id)}
        ${composerHtml(t.id, 'Reply…', '', THREAD_HINT, true)}
      </div>`;
    }

    // A FILED thread, and the reason the archive is worth opening: not a
    // dimmed copy of the thread but a record OF it — the passage, and a
    // paragraph saying what the comment asked and what came of it. The
    // Resolved section read top to bottom is then a digest of decisions,
    // which is the thing a reader actually wants weeks later; the thread
    // itself is still right there, one click down, in place.
    //
    // `summary` is whatever the record holds: the instant heuristic the
    // companion wrote when the reader clicked resolve, or the agents' three
    // to five sentences once that job has drained over the top of it. The
    // card cannot tell and does not need to.
    function resolvedCardHtml(t) {
      const orph = threadStatus(t, D.orphans[t.id]).orphaned;
      const open = !!D.resolvedCards[t.id];
      const author = threadAuthor(t);
      const cls = ['card', 'resolved', open ? 'unfolded' : '', orph ? 'orphaned' : '',
        D.focused === t.id ? 'focused' : '', turnBusy(t.id) ? 'working' : ''].filter(Boolean).join(' ');
      const n = (t.msgs || []).length;
      const by = t.resolved_by ? ` by ${esc(t.resolved_by)}` : '';
      const pending = !t.summary_by;   // still the companion's placeholder
      return `<div class="${cls}" data-thread="${esc(t.id)}" style="--author:${speakerColor(author)}">
        ${heldHtml(t)}
        <div class="chead">
          ${quoteHtml(t, orph)}
          ${reopenBtn(t)}
        </div>
        ${whereHtml(t)}${blygPassageHtml(t)}
        ${broodHtml(t)}
        ${memoryLineHtml(t)}
        <p class="digest${pending ? ' provisional' : ''}">${esc(t.summary || '')}</p>
        <div class="drow">
          <button class="dtoggle" data-act="resolved-card" data-target="${esc(t.id)}" type="button" aria-expanded="${open ? 'true' : 'false'}">${open ? '▾ hide the thread' : `▸ show the thread (${n} message${n === 1 ? '' : 's'})`}</button>
          <span class="dmeta" title="resolved${by}">${pending ? 'summarizing…' : `filed${by}`}</span>
          <button class="rebtn dsum" data-act="summarize" data-target="${esc(t.id)}" type="button" title="ask the agents to write this summary again" aria-label="rewrite this summary">↻</button>
        </div>
        ${open ? `<div class="thread">${msgsHtml(t.id, t.msgs)}${outboxHtml(t.id)}${streamsHtml(t.id)}</div>
          ${statusHtml(t.id)}
          ${composerHtml(t.id, 'Reply — replying reopens this thread…', '', THREAD_HINT, true)}` : ''}
      </div>`;
    }

    function pendingHtml() {
      const p = D.pending;
      const out = outboxHtml('__new__');
      // A STRIKE NEEDS NO WORDS. The line through the passage has already said
      // "this should come out"; the box under it is for saying why, and Send
      // files the suggestion whether or not anything was typed. So the
      // placeholder invites rather than demands, and the hint says what an
      // empty Send will do — otherwise the reader cannot know it is allowed.
      const struck = p && p.mark === 'strike';
      return `<div class="card pending${struck ? ' struck' : ''}${D.focused === '__new__' ? ' focused' : ''}" data-thread="__new__" style="--author:${MY_COLOR}">
        <div class="quote${struck ? ' struck' : ''}" title="${struck ? 'the passage you struck through' : 'the passage you selected'}">“${esc(p.quote)}”${
          struck ? '<span class="badge strike-badge">suggested deletion</span>' : ''}</div>
        ${out ? `<div class="thread">${out}</div>` : ''}
        ${composerHtml('__new__',
          struck ? 'Why it should go — optional…' : 'Comment on this passage…',
          '<button class="cancel" data-act="cancel-new" type="button">Cancel</button>',
          struck ? 'Send files the strikeout — a note is optional' : THREAD_HINT, true)}
        ${statusHtml('__new__')}
      </div>`;
    }

    // Whose messages carry the edit affordance. A page's messages may now come
    // from ANY handle (a shared companion), so "mine" is the identity this
    // browser is configured with — the handle from the options page, or, on a
    // local companion, whatever the owner is called. content.js supplies it
    // (setAuthor) as soon as the background has answered.
    const sameAuthor = a =>
      String(a || '').toLowerCase() === String(D.author || opts.author || 'you').toLowerCase();

    // The reader's own colour is the braid's green, not a hash of their handle
    // — theirs is the one identity in the transcript somebody is actually
    // looking for while scrolling, and the one the eye should find without
    // reading. Every other handle on a shared companion keeps its hue.
    const MY_COLOR = 'var(--you)';
    const speakerColor = a => (!isBot(a) && sameAuthor(a)) ? MY_COLOR : authorColor(a);

    // The companion is a process the user has to have started. When it is down
    // that is the single most important thing on screen — so it gets the actual
    // steps, in order, with the commands as copyable code, not a name-drop and
    // not a 12px grey dot.
    // …but "offline" is the wrong word for the other way this can fail. When
    // the EXTENSION was reloaded under an open tab, the companion is running
    // perfectly and nothing in this tab can reach it — telling that reader to
    // go and start a server they already started is a wild goose chase. One
    // sentence, no steps, no retry button (there is nothing to retry).
    // Sign-in needed is neither: the companion is up and Cloudflare Access is asking this browser to sign in. One line and one
    // button; the button opens the companion's address in a tab (content.js onSignin) and everything resumes once signed in.
    const offlineHtml = () => D.conn === 'signin'
      ? `<div class="notice"><b>${esc(CFG.CONN_NOTICE.signin)}</b>` +
        `<div class="sub">sign in once in the tab it opens (an emailed code); this drawer reconnects by itself</div>` +
        `<button data-act="signin" type="button">Sign in</button></div>`
      : D.conn === 'reload'
      ? `<div class="notice"><b>${esc(CFG.CONN_NOTICE.reload)}</b>` +
        `<div class="sub">the companion is fine; this tab's copy of the extension is not</div></div>`
      : D.conn === 'offline'
      ? `<div class="notice"><b>${esc(CFG.CONN_NOTICE.offline)}</b>` +
        `<ol class="steps">` +
        `<li>open Terminal</li>` +
        `<li>run: <code>botference plugin</code>` +
        `<div class="sub">first time? run it from your botference folder; after that it works from anywhere</div></li>` +
        `<li>come back and hit retry</li>` +
        `</ol>` +
        `<div class="alt">one-time alternative: <code>botference plugin --install-autostart</code> ` +
        `— starts at login, no terminal again (macOS)</div>` +
        `<button data-act="retry" type="button">↻ Retry connection</button></div>`
      // a request that ran out of time (config.js timeoutLine): one plain line
      // saying what did not go through. Under the offline card it would only
      // repeat what that card says, so it shows only while the link is up.
      : D.timeout
      ? `<div class="notice timeout">${esc(D.timeout)}</div>`
      : '';

    // Sites where nothing can be wrapped keep the pane (and its history) but
    // say so where the comments would be, in the same words as the tooltip.
    const nohlHtml = () => CAPS.highlights ? ''
      : `<div class="nohl">${esc(NOHL)}</div>`;

    // Which margin owns this page, said out loud, with the other choice next
    // to it.
    //
    // WHERE. At the top of the Comments tab, not behind a gear. The note is
    // the sentence that explains why the page's own 💬 stopped appearing (or
    // why ours did), and the switch is the answer to that sentence — putting
    // them anywhere apart makes the reader hunt for a setting they do not yet
    // know exists. A gear popover would also be a new surface on a drawer that
    // has none, and the Comments tab is precisely where a reader goes when
    // they wonder where their comments went.
    //
    // It is shown in BOTH states, so the arrangement is never a mystery and is
    // always one click from being the other one. The default state is the
    // quieter of the two: nothing has gone wrong, and the reader who never
    // wonders should not be made to read a box about it.
    const standdownHtml = () => {
      if (!RH.hosts || !CAPS.highlights) return '';
      const own = standDown();          // the page's own commenting has it
      return `<div class="standdown${own ? ' pageown' : ''}" role="status">` +
        `<span class="sdtext">${own
          ? esc('This page’s own review commenting is handling the margin — new comments there won’t reach the bots. Discuss threads already here still work.')
          : esc('Discuss is handling comments on this page, so its own 💬 is put away — one margin, and your comments reach the bots.')
        }</span>` +
        `<button class="sdbtn" data-act="page-comments" data-want="${own ? '0' : '1'}" type="button" ` +
        `title="${own ? esc('Comment with Discuss on this page instead') : esc('Give the margin back to this page’s own review commenting')}">` +
        `${own ? 'let Discuss comment here' : 'use the page’s own commenting'}</button></div>`;
    };

    // The reader's switch for the track changes on the PAGE — the old wording,
    // struck through, beside the wording a bot's change put in its place.
    //
    // WHERE. In the Comments pane with the standdown note, and for the same
    // reason: it is the answer to a question the page itself raises ("why is
    // there a struck sentence in my draft?"), and a setting behind a gear the
    // reader has to go looking for is a setting they never find. It renders
    // only where there IS such a passage — a control for something that is not
    // on the page is clutter in the pane the reader came here for.
    //
    // Default ON, which is the whole point: the change should be visible
    // without being asked for.
    const trackHtml = () => {
      if (!TC.threads.length || !CAPS.highlights) return '';
      const n = TC.threads.length;
      const what = n === 1 ? 'One passage on this page was rewritten'
        : `${n} passages on this page were rewritten`;
      return `<div class="trackbar${TC.on ? ' on' : ''}" role="status">` +
        `<span class="tctext">${esc(what)}${TC.on
          ? esc(' — the old wording is shown struck through, in place.')
          : esc(' — the changes are hidden on the page.')}</span>` +
        `<button class="sdbtn" data-act="track-changes" data-want="${TC.on ? '0' : '1'}" type="button" ` +
        `title="${TC.on ? esc('Hide the struck-through old wording on the page')
          : esc('Show the old wording, struck through, where each change landed')}">` +
        `${TC.on ? 'hide changes on the page' : 'show changes on the page'}</button></div>`;
    };

    // ── the comments the file came with ───────────────────────────────────
    // OFFERED, NEVER AUTOMATIC. A paper marked up by a supervisor holds
    // somebody else's words with somebody else's name on them, and filing
    // those into the reader's own record without asking is a decision only the
    // reader gets to make. So: one card, one number, two buttons, at the top
    // of the pane where the comments would be.
    //
    // It draws only for the OWNER (the companion refuses anybody else, and a
    // button that produces a 403 is a worse answer than no button), only while
    // something is genuinely un-imported, and never again in this tab once it
    // has been answered either way.
    const pdfImportHtml = () => {
      if (!D.owner || PDF.dismissed || !PDF.pending) return '';
      const n = PDF.pending;
      const some = PDF.total !== n;
      return `<div class="pdfimport" role="status">` +
        `<span class="pitext"><b>This PDF carries ${n} comment${n === 1 ? '' : 's'}</b>` +
        esc(some ? ` not yet in this margin (${PDF.total} in the file).`
          : ' — highlights and notes written into the file itself.') +
        esc(' Import them and they become ordinary threads: quoted, dated, in their author’s name.') +
        `</span>` +
        (PDF.err ? `<span class="pierr">${esc(PDF.err)}</span>` : '') +
        `<span class="piacts">` +
        `<button class="sdbtn" data-act="pdf-import" type="button"${PDF.busy ? ' disabled' : ''}
           title="${esc('Bring the file’s own comments into this page as threads')}">${
          PDF.busy ? 'importing…' : `import ${n} comment${n === 1 ? '' : 's'}`}</button>` +
        `<button class="rebtn pino" data-act="pdf-import-no" type="button"${PDF.busy ? ' disabled' : ''}
           title="${esc('Leave them in the file — you can import later by reopening this PDF')}">not now</button>` +
        `</span></div>`;
    };

    // ── …and the same card, for the copy going the other way ──────────────
    // An export is a file appearing somewhere on this Mac, and the reader has
    // no way to check except to go and look. So it is reported here, in the
    // pane, in the same shape as the offer above: what is happening while it
    // happens, then where it landed and how much of the margin went with it —
    // or, if it failed, why, and that stays up until it is read.
    const pdfSavedHtml = () => {
      const o = PDF.out;
      if (!o) return '';
      const bad = o.kind === 'err';
      return `<div class="pdfimport pdfsaved${bad ? ' bad' : ''}" role="status" aria-live="polite">` +
        `<span class="pitext"><b>${esc(o.text)}</b>${o.sub ? esc(' ' + o.sub) : ''}</span>` +
        (o.kind === 'busy' ? '' :
          `<span class="piacts"><button class="rebtn pino" data-act="pdf-saved-ok" type="button"
             title="Dismiss">${bad ? 'dismiss' : 'ok'}</button></span>`) +
        `</div>`;
    };

    // Something the bots are about to answer WITHOUT — the page text a site
    // adapter could not read (content.js sets it). It belongs in Page chat
    // because that is where the user is typing the question, and it is
    // dismissible because it reports a turn already spent, not a task: there
    // is nothing to do here but reload the tab.
    const warnHtml = () => D.warn
      ? `<div class="ctxwarn" role="status"><span class="wtext">${esc(D.warn)}</span>` +
        `<button class="rebtn wclose" data-act="warn-dismiss" type="button" ` +
        `title="Dismiss" aria-label="Dismiss this warning">✕</button></div>`
      : '';

    // ── the tasks card: the current checklist, never lost to scroll ────────
    // The bots write and rewrite markdown checklists as a plan moves, and the
    // live one ends up wherever the conversation happened to leave it — twenty
    // replies up a comment thread, or above a bot turn in Page chat. So the top
    // of the drawer carries the checklist from the NEWEST message on this page
    // that has one, whichever conversation it is in, and a revised list
    // REPLACES it: there is only ever one list here and it is the current one.
    // No list anywhere on the page → no card.
    //
    // It is rendered into BOTH panes (renderComments and renderChat), at the
    // top of each pane's own scrolling content. The tab bar sits above the
    // panes and each pane scrolls alone, so there is no shared strip to pin it
    // to — and a list that came out of a comment thread is exactly what a
    // reader typing in Page chat needs to see. Both copies are built from the
    // same message text, so they cannot disagree.
    //
    // NOTHING is stored and nothing is remembered: `D.tasks` is recomputed
    // from the record on the render paths that already exist (a message
    // arriving, a tick coming back, a refetch), which is why a revision
    // replaces the card by itself and why there is no polling here.
    //
    // Ticks are the transcript's own ticks — the SAME /tick call, which is a
    // message edit the companion performs and answers with (see "checklists"
    // below). The card holds no checkbox state of its own; both renderings come
    // out of the message text, so they move together by construction.
    const READONLY_TIP = 'this list lives in the council chat — tick it there';
    // The same shape renderMarkdown's BULLET/NUMBER + TASK pair recognises, so
    // "there is a checklist in here" and "these are its boxes" can never
    // disagree. Deliberately not run over the envelope-stripped text: a room
    // footer is JSON and cannot hold a checklist line.
    const TASK_LINE = /^[ \t]*(?:[-*+]|\d{1,9}[.)])\s+\[[ xX]\]\s/;
    const hasTasks = text =>
      String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n').some(l => TASK_LINE.test(l));

    // How old a message is, for "newest wins". A live message has a real
    // timestamp; a RESTORED one (workspace.mjs sessionTail) has an ADDRESS
    // (`<sid>#<n>`) and no date at all — and it is history: every live message
    // on the page was written after the council chat it was restored from. So
    // restored messages sort below everything live, and among themselves by
    // their ordinal in the session.
    function msgAge(m) {
      if (m && m.restored) {
        const n = Number(String(m.ts || '').split('#')[1]);
        return -1e15 + (isFinite(n) ? n : 0);
      }
      const t = Date.parse((m && m.ts) || '');
      return isFinite(t) ? t : 0;
    }

    // The newest message on this page carrying a checklist, across every
    // comment thread AND page chat. Each conversation is scanned from its END
    // and abandoned at its first hit — its own array order is authoritative, so
    // that is one comparison per conversation, not one per message.
    function taskSource() {
      const convos = ((D.page && D.page.threads) || []).map(t => ({ target: t.id, thread: t, msgs: t.msgs || [] }));
      // page chat last: it is the live conversation, so it takes a tie (two
      // messages CAN share a millisecond — see findMsg)
      convos.push({ target: PAGE_TARGET, thread: null, msgs: (D.page && D.page.page_chat) || [] });
      let best = null;
      for (const c of convos) {
        for (let i = c.msgs.length - 1; i >= 0; i--) {
          const m = c.msgs[i];
          // a tool-activity row is process detail, not an answer, and is not
          // rendered as markdown at all
          if (!m || m.kind === 'tools' || !hasTasks(m.text)) continue;
          const key = msgAge(m);
          // an ADDRESS, not the object: the card resolves it through findMsg,
          // exactly as the transcript's own renderer and /tick do, so the two
          // cannot end up rendering two different copies of one message
          if (!best || key >= best.key) {
            best = { target: c.target, thread: c.thread, ts: m.ts, author: m.author,
                     restored: !!m.restored, key };
          }
          break;
        }
      }
      return best;
    }
    // the message the card is showing, addressed the way every other
    // message-addressing path in here addresses one
    const taskMsg = () => (D.tasks ? findMsg(D.tasks.target, D.tasks.ts, D.tasks.author) : null);

    const trunc = (s, n) => {
      const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
      return t.length > n ? t.slice(0, n - 1) + '…' : t;
    };

    // The project's standing list, above the page's own card on a project
    // artifact page. Text only — no markdown, no ticking, no source jump:
    // this list has no message behind it, it has a file behind it.
    const projectTasks = () => {
      const p = D.project;
      if (!p || !isYes(p) || !Array.isArray(p.tasks)) return [];
      return p.tasks
        .filter(t => t && typeof t === 'object' && String(t.text || '').trim())
        .map(t => ({ text: String(t.text).trim(), done: !!t.done }));
    };

    function projectTaskCardHtml() {
      const items = projectTasks();
      if (!items.length) return '';
      const open = D.ptasksOpen;
      const done = items.filter(t => t.done).length;
      const name = (D.project && (D.project.project_title || D.project.project_id)) || '';
      const hide = open ? '' : ' hidden';
      return `<div class="tasks ptasks ro${open ? '' : ' folded'}">
        <div class="taskhead">
          <button class="taskfold" data-act="ptasks-fold" type="button" aria-expanded="${open ? 'true' : 'false'}"
            title="${open ? 'fold the project list away' : 'show the project list'}">
            <span class="tcaret" aria-hidden="true">${open ? '▾' : '▸'}</span>Project tasks<span class="tcount">${done}/${items.length}</span></button>
        </div>
        <div class="taskbody"${hide}><ul class="md-tasklist">${items.map(t =>
          `<li class="md-task${t.done ? ' done' : ''}"><input type="checkbox" class="md-tick" disabled${
            t.done ? ' checked' : ''} aria-label="${t.done ? 'done' : 'not done'}"><span class="md-tasktext">${
            esc(t.text)}</span></li>`).join('')}</ul></div>
        <div class="tasknote"${hide}>${esc(name)} · TASKS.md — the bots keep it; read-only here</div>
      </div>`;
    }

    // The shell only. The list itself is DOM, built by fillTasks() from the
    // message text — markdown never travels as an HTML string in here.
    function taskCardHtml() {
      const s = D.tasks;
      if (!s) return '';
      const open = D.tasksOpen;
      const ro = !!s.restored;
      const hide = open ? '' : ' hidden';
      return `<div class="tasks${open ? '' : ' folded'}${ro ? ' ro' : ''}"
        data-taskfor="${esc(s.target)}" data-taskts="${esc(s.ts)}" data-taskauthor="${esc(s.author)}"
        style="--author:${speakerColor(s.author)}">
        <div class="taskhead">
          <button class="taskfold" data-act="tasks-fold" type="button" aria-expanded="${open ? 'true' : 'false'}"
            title="${open ? 'fold the task list away' : 'show the task list'}">
            <span class="tcaret" aria-hidden="true">${open ? '▾' : '▸'}</span>Tasks<span class="tcount"></span></button>
          <button class="rebtn taskjump" data-act="tasks-jump" type="button"
            title="go to the message this list came from" aria-label="go to the message this list came from">↑ source</button>
        </div>
        <div class="taskbody"${hide}></div>
        ${ro ? `<div class="tasknote"${hide}>from the council chat — tick it there</div>` : ''}
        <div class="taskmeta"${hide}></div>
      </div>`;
    }

    // Move the checklists out of a fresh rendering of the source message and
    // into the card — the lists only, never the prose around them. Rendering
    // the WHOLE message is the point: `data-tick` is an ordinal over the
    // message, so the card's boxes address exactly the same boxes the
    // transcript's do, and a /tick from either lands on the same line.
    function fillTasks() {
      const s = D.tasks;
      const msg = taskMsg();
      if (!D.mounted || !s || !msg) return;
      const text = splitEnvelopes(String(msg.text == null ? '' : msg.text)).text;
      // …the PAGE's cards only. The project's card (.ptasks) is built whole
      // by projectTaskCardHtml() from a file, not from a message, and used to
      // be overwritten here with this page's list — two identical cards, one
      // of them lying about where it came from.
      D.shadow.querySelectorAll('.tasks:not(.ptasks)').forEach(sec => {
        const body = sec.querySelector('.taskbody');
        if (!body) return;
        body.textContent = '';
        const frag = renderMarkdown(text);
        frag.querySelectorAll('ul.md-tasklist, ol.md-tasklist').forEach(l => body.appendChild(l));
        const boxes = [...body.querySelectorAll('.md-tick')];
        const done = boxes.filter(b => b.checked).length;
        // A restored council message is READ-ONLY here for the same reason it
        // is offered no ✎ and no ✕ in the transcript: ticking it would mean
        // editing a council session this companion does not own. The list still
        // shows, and ↑ source still goes to it.
        if (s.restored) boxes.forEach(b => { b.disabled = true; b.title = READONLY_TIP; });
        const count = sec.querySelector('.tcount');
        if (count) count.textContent = boxes.length ? `${done}/${boxes.length}` : '';
        const meta = sec.querySelector('.taskmeta');
        if (meta) {
          meta.textContent = [
            s.author || '',
            `${done}/${boxes.length} done`,
            s.thread ? '“' + trunc(s.thread.quote, 38) + '”' : 'page chat',
          ].filter(Boolean).join(' · ');
        }
      });
    }

    // ↑ source. Whatever it takes to put the message on screen: the right tab,
    // the conversation's window grown up to it (an older list is exactly what
    // a long thread does not draw at first) and spotlit the way a highlight click spotlights it, then the
    // message itself flashed so the eye finds it among its neighbours.
    function jumpToTasks() {
      const s = D.tasks;
      if (!s || !D.mounted) return;
      const chat = s.target === PAGE_TARGET;
      if (D.view === 'pages') showThreads();
      if (D.tab !== (chat ? 'chat' : 'comments') && CAPS.highlights) {
        D.tab = chat ? 'chat' : 'comments';
        paintTabs();
        rememberTab();
      }
      // the window — a chat's or a thread's — grows up to the message
      widenTo(s.target, s.ts, s.author);
      if (!chat) focus(s.target);            // reveals a FILED thread, and dims the rest
      render();                              // …and the wider window lands here
      const pane = chat ? D.el.chat : D.el.comments;
      const reply = [...pane.querySelectorAll('.reply[data-ts]')].find(r =>
        r.getAttribute('data-ts') === String(s.ts) &&
        r.getAttribute('data-author') === String(s.author));
      if (!reply) { if (!chat) scrollToThread(s.target); return; }
      const top = reply.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
      pane.scrollTop = Math.max(0, top - 10);
      reply.classList.add('tasksrc');
      setTimeout(() => reply.classList.remove('tasksrc'), 1600);
    }

    // A proposal's preview clicked on the page: its card, on screen. The same
    // landing ↑ source gives a message — the right tab, the thread's window grown to it
    // and spotlit where the card was made in one, the card itself flashed —
    // and nothing else: no state changes, no answer is given. Returns whether
    // the card was found.
    function focusSuggestion(target, ts, id) {
      if (!D.mounted || !id) return false;
      const chat = target === PAGE_TARGET || !CAPS.highlights;
      // BUBBLES ON, PANEL SHUT, and the card was made in a THREAD: it opens in
      // that thread's bubble, fanned if the card is behind the lip, and is
      // flashed there. (A page-chat card has no passage to put a bubble
      // beside, so it still opens the panel's chat tab, below.)
      if (!chat && bubblesOn() && !D.opened) {
        showBubble(target);
        const find = () => { const b = bubbleEl(target);
          return b && b.querySelector('.sgcard[data-sg="' + cssq(id) + '"]'); };
        if (!find() && !bubFanned(target)) fanBubble(target);
        const card = find();
        if (!card) return false;
        card.scrollIntoView({ block: 'nearest' });
        card.classList.add('tasksrc');
        setTimeout(() => card.classList.remove('tasksrc'), 1600);
        return true;
      }
      if (D.view === 'pages') showThreads();
      if (D.tab !== (chat ? 'chat' : 'comments')) {
        D.tab = chat ? 'chat' : 'comments';
        paintTabs();
        rememberTab();
      }
      // a long conversation's older part is not drawn until it is asked for
      widenTo(target, ts, null, m => ((m && m.suggestions) || []).some(c => c && String(c.id) === String(id)));
      if (!chat) focus(target);
      render();
      const pane = chat ? D.el.chat : D.el.comments;
      const card = pane && pane.querySelector('.sgcard[data-sg="' + cssq(id) + '"]');
      if (!card) { if (!chat) scrollToThread(target); return false; }
      const top = card.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
      pane.scrollTop = Math.max(0, top - 10);
      card.classList.add('tasksrc');
      setTimeout(() => card.classList.remove('tasksrc'), 1600);
      return true;
    }

    // ---- notes and bot discussions: the pill row ------------------------
    // All · Notes · With bots, sticky at the top of the Comments list. Which
    // pill a thread is under is threadKind's answer and nobody else's; the
    // counts are UNRESOLVED threads, what pressing the pill leaves to do.
    //
    // THE one function that changes D.commentPill. Refuses anything outside
    // COMMENT_PILLS. `how` is 'choose' (the reader pressed it: remembered for
    // this page) or 'restore' (read back from storage, or put back to the
    // default by a change of page: nothing written). A real change lets go of
    // every hold — "until the reader changes pill" — and of the record of what
    // was on screen, which described the pill being left.
    function setCommentPill(pill, how) {
      if (!pillOk(pill)) return false;
      if (pill !== D.commentPill) {
        D.commentPill = pill;
        releaseHolds();
      }
      if (how === 'choose') rememberPill();
      return true;
    }
    // THE one function that changes D.pillHolds (holdMove refuses the illegal
    // moves): 'held' keeps a thread on screen under a pill it no longer fits,
    // 'free' lets it go
    function moveHold(id, to) {
      if (!holdMove(D.commentPill, threadById(id), to)) return false;
      if (to === 'held') D.pillHolds[id] = 'held';
      else delete D.pillHolds[id];
      return true;
    }
    function releaseHolds() {
      for (const id of Object.keys(D.pillHolds)) moveHold(id, 'free');
      D.pillShown = {};
    }
    const isHeld = t => !!t && D.pillHolds[t.id] === 'held';
    const inPill = t => pillFits(D.commentPill, t) || isHeld(t);
    // Run by every Comments render, before the list is cut. A thread that was
    // on screen under this pill last time and no longer fits it is held; a
    // held one that fits again (a bot message deleted, an edit undone) is
    // simply back where it belongs and the hold goes; a hold on a thread that
    // is no longer on the page goes with it.
    function syncHolds(all) {
      const here = {};
      for (const t of all) {
        here[t.id] = true;
        const fits = pillFits(D.commentPill, t);
        if (fits && isHeld(t)) moveHold(t.id, 'free');
        else if (!fits && !isHeld(t) && D.pillShown[t.id]) moveHold(t.id, 'held');
      }
      for (const id of Object.keys(D.pillHolds)) if (!here[id]) moveHold(id, 'free');
    }
    // unresolved threads per pill — the numbers on the pills
    function pillCounts(all) {
      const n = { all: 0, notes: 0, bots: 0 };
      for (const t of all || []) {
        if (isResolved(t)) continue;
        n.all++;
        n[PILL_OF_KIND[threadKind(t)]]++;
      }
      return n;
    }
    function pillBarHtml(all) {
      const n = pillCounts(all);
      return `<div class="kindbar" role="group" aria-label="Show notes or discussions with the bots">`
        + COMMENT_PILLS.map(p => `<button class="kpill${D.commentPill === p ? ' on' : ''}" type="button"
            data-act="comment-pill" data-pill="${p}" aria-pressed="${D.commentPill === p}"
            >${PILL_LABEL[p]}<span class="cn">${n[p]}</span></button>`).join('')
        + `</div>`;
    }
    // the one line a held card carries: where the thread lives now
    function heldHtml(t) {
      if (!isHeld(t)) return '';
      return `<div class="moved" role="note">Moved to ${PILL_LABEL[PILL_OF_KIND[threadKind(t)]]}</div>`;
    }
    // ---- the chosen pill, per page --------------------------------------
    // One key holds every page's choice ({url: pill}), read-modify-write like
    // the tab memory. Only a choice other than All is kept — All is what a page
    // opens in anyway — and the oldest pages fall off past PILL_PAGES_MAX, so
    // the key cannot grow without bound.
    const pillPage = () => (D.page && D.page.url ? String(D.page.url) : '');
    function rememberPill() {
      const url = pillPage();
      if (!url) return;
      const pill = D.commentPill;
      readKey(PILL_KEY, m => {
        const next = { ...((m && typeof m === 'object') ? m : {}) };
        delete next[url];
        if (pill !== 'all') next[url] = pill;
        const keys = Object.keys(next);
        for (let i = 0; i < keys.length - PILL_PAGES_MAX; i++) delete next[keys[i]];
        writeKey(PILL_KEY, next);
      });
    }
    function restorePill() {
      const url = pillPage();
      if (!url) return;
      readKey(PILL_KEY, m => {
        const want = m && typeof m === 'object' ? m[url] : '';
        // the reader may have moved on (or pressed a pill) in the meantime
        if (pillPage() !== url || !pillOk(want) || D.commentPill === want) return;
        setCommentPill(want, 'restore');
        render();
      });
    }

    // Order mode is opt-in and remembered; numbers describe the saved list,
    // the same list consumed by bulk publishing. Creation order is recoverable.
    let orderMode = 'off', orderRequest = 'idle', orderError = '', orderDrag = '';
    function setOrderMode(value) {
      orderMode = value === 'on' ? 'on' : 'off';
      writeKey('bfp:thread-order-numbers', orderMode);
      render();
    }
    const orderAvailable = () => D.owner && typeof opts.onThreadOrder === 'function';
    const orderOn = () => orderMode === 'on' && orderAvailable();
    const orderThreads = () => (D.page && D.page.threads) || [];
    function orderControls(t) {
      if (!orderOn()) return '';
      const i = orderThreads().findIndex(x => x.id === t.id);
      const busy = orderRequest === 'saving';
      return `<span class="thread-order-controls"><button type="button" class="rebtn order-handle" draggable="${!busy}" data-order-drag="${esc(t.id)}" title="Drag to reorder comment ${i + 1}" aria-label="Drag comment ${i + 1}">#${i + 1} ⋮⋮</button>
        <button type="button" class="rebtn" data-act="order-up" data-target="${esc(t.id)}" aria-label="Move comment ${i + 1} up" ${i === 0 || busy ? 'disabled' : ''}>↑</button>
        <button type="button" class="rebtn" data-act="order-down" data-target="${esc(t.id)}" aria-label="Move comment ${i + 1} down" ${i === orderThreads().length - 1 || busy ? 'disabled' : ''}>↓</button></span>`;
    }
    function orderBar() {
      if (!orderAvailable() || !orderThreads().length) return '';
      return `<div class="thread-order-bar"><button type="button" class="rebtn" data-act="order-toggle" aria-pressed="${orderOn()}">Order numbers: ${orderOn() ? 'on' : 'off'}</button>${orderOn() ? `<button type="button" class="rebtn" data-act="order-created" ${orderRequest === 'saving' ? 'disabled' : ''}>Creation order</button><span>Drag a numbered handle or use ↑ ↓. This order is used when publishing together.</span>` : ''}${orderError ? `<span role="alert">${esc(orderError)}</span>` : ''}</div>`;
    }
    async function saveThreadOrder(ids) {
      if (!D.owner || orderRequest !== 'idle') return;
      const expected = orderThreads().map(t => t.id);
      if (JSON.stringify(ids) === JSON.stringify(expected)) return;
      orderRequest = 'saving'; orderError = ''; render();
      try {
        const r = await cb('onThreadOrder')(ids, expected);
        if (!r || !r.ok) orderError = (r && r.error) || 'Could not save the comment order.';
      } catch (_) { orderError = 'Could not save the comment order. Try again.'; }
      finally { orderRequest = 'idle'; render(); }
    }
    function moveThreadOrder(id, delta) {
      const ids = orderThreads().map(t => t.id), at = ids.indexOf(id), to = at + delta;
      if (at < 0 || to < 0 || to >= ids.length) return;
      ids.splice(at, 1); ids.splice(to, 0, id); saveThreadOrder(ids);
    }
    function creationThreadOrder() {
      const sorted = orderThreads().map((t, i) => ({ t, i, ts: (t.msgs || []).find(m => m && m.ts)?.ts || '' }))
        .sort((a, b) => String(a.ts).localeCompare(String(b.ts)) || a.i - b.i);
      saveThreadOrder(sorted.map(x => x.t.id));
    }
    let orderLayer = null, orderFrame = 0;
    function paintOrderNumbers() {
      if (!D.shadow) return;
      if (!orderLayer || !orderLayer.isConnected) {
        orderLayer = document.createElement('div'); orderLayer.className = 'highlight-order-layer';
        orderLayer.setAttribute('aria-hidden', 'true'); D.shadow.appendChild(orderLayer);
      }
      orderLayer.textContent = '';
      if (!orderOn()) return;
      orderThreads().forEach((t, i) => {
        const rs = markRects(t.id), r = rs[rs.length - 1];
        if (!r || r.bottom < 0 || r.top > innerHeight) return;
        const n = document.createElement('span'); n.className = 'highlight-order-number'; n.textContent = String(i + 1);
        n.style.left = Math.max(0, Math.min(innerWidth - 28, r.right + 2)) + 'px';
        n.style.top = Math.max(0, r.top - 6) + 'px'; orderLayer.appendChild(n);
      });
    }
    function scheduleOrderNumbers() {
      if (orderFrame) return;
      orderFrame = requestAnimationFrame(() => { orderFrame = 0; paintOrderNumbers(); });
    }

    function renderComments() {
      const all = (D.page && D.page.threads) || [];
      syncHolds(all);
      // The pill is applied ONCE, here, before the buckets are cut — so the
      // open list, Ready for review and the Resolved archive are all the same
      // slice, their counts are counts under this pill, and every fold state
      // carries on untouched.
      const threads = orderOn() ? all : all.filter(inPill);
      D.pillShown = {};
      for (const t of threads) D.pillShown[t.id] = true;
      // nothing to separate on a page with no comments at all — unless a pill
      // is chosen, which must stay visible so it can be un-chosen
      const bar = !orderOn() && (all.length || D.commentPill !== 'all') ? pillBarHtml(all) : '';
      // three buckets, in the order a thread travels through them: still
      // waiting on somebody → answered and waiting on the reader → filed
      const live = threads.filter(t => !isResolved(t));
      const open = orderOn() ? threads : live.filter(t => !isAddressed(t));
      const ready = orderOn() ? [] : live.filter(isAddressed);
      const done = orderOn() ? [] : threads.filter(isResolved);
      // the file's own comments, offered. Held in a variable because it also
      // answers the empty state below: "No comments yet" directly under "this
      // PDF carries 7 comments" is two sentences contradicting each other.
      const pdfOffer = pdfImportHtml();
      let html = orderBar() + bar + pubQueueHtml() + offlineHtml() + nohlHtml() + standdownHtml() + trackHtml() + qnoteHtml()
        + pdfOffer + pdfSavedHtml() + docNotesHtml() + projectTaskCardHtml() + taskCardHtml();
      html += D.pending ? pendingHtml() : '';
      // a pill with nothing under it says so in one plain line — "No comments
      // yet" under a pill row with numbers on it would be a plain lie
      if (D.commentPill !== 'all' && !threads.length && !D.pending) {
        html += `<div class="empty pillempty">${D.commentPill === 'notes'
          ? 'No notes on this page yet.' : 'No bot discussions on this page yet.'}</div>`;
      } else if (!threads.length && !D.pending && !pdfOffer && CAPS.highlights && !standDown()) {
        html += `<div class="empty"><b>No comments yet</b>Select any text on the page and hit 💬.</div>`;
      } else if (!live.length && !D.pending && CAPS.highlights && !standDown()) {
        // every thread on this page is filed — say so, rather than showing the
        // "no comments yet" line above a section full of them. (A thread that
        // is merely READY is not filed: it is exactly what the reader still
        // has to do, so "all clear" would be a lie while one is sitting there.)
        const what = D.commentPill === 'notes' ? 'note' : D.commentPill === 'bots' ? 'bot discussion' : 'comment';
        html += `<div class="empty allclear"><b>All clear</b>Every ${what} on this page is resolved.</div>`;
      }
      html += open.map(cardHtml).join('');
      // BETWEEN the open list and the archive, because that is where these
      // threads are in their life: past the bots, not yet past the reader.
      // Collapsible like the archive — a page whose whole review came back at
      // once would otherwise bury the threads still waiting on a bot — but
      // OPEN by default, and its cards are the ordinary cards, because a
      // thread here is still a live conversation that takes replies.
      if (ready.length) {
        html += `<div class="ready-sec${D.readyOpen ? ' open' : ''}">
          <button class="ready-head" data-act="ready-toggle" type="button" aria-expanded="${D.readyOpen ? 'true' : 'false'}">
            <span class="rcaret" aria-hidden="true">${D.readyOpen ? '▾' : '▸'}</span>Ready for review <span class="rcount">${ready.length}</span>
          </button>
          ${D.readyOpen ? `<div class="ready-list">${ready.map(cardHtml).join('')}</div>` : ''}
        </div>`;
      }
      // ONE collapsed section at the bottom, never a tab: the archive is the
      // foot of this page's list, not a place to navigate to. Closed by
      // default, and its cards are not built at all until it is opened — a
      // page with sixty filed threads must cost nothing to scroll past.
      if (done.length) {
        html += `<div class="resolved-sec${D.resolvedOpen ? ' open' : ''}">
          <button class="resolved-head" data-act="resolved-toggle" type="button" aria-expanded="${D.resolvedOpen ? 'true' : 'false'}">
            <span class="rcaret" aria-hidden="true">${D.resolvedOpen ? '▾' : '▸'}</span>Resolved <span class="rcount">${done.length}</span>
          </button>
          ${D.resolvedOpen ? `<div class="resolved-list">${done.map(resolvedCardHtml).join('')}</div>` : ''}
        </div>`;
      }
      D.el.comments.innerHTML = html;
      // the dim rides the PANE, not the cards, so a re-render mid-focus can't
      // strand a stale dim on rebuilt rows — the class survives innerHTML
      D.el.comments.classList.toggle('dim-others', !!D.focused);
      // the tab counts what still wants the reader — the list visibly shrinks
      // as they sweep down it, which is the whole point of resolving. A READY
      // thread still wants them (that is what ready means), so it counts:
      // the number is every unresolved thread, exactly as it always was.
      // the tab badge is a WORKLOAD number, not a view number: it counts every
      // unresolved thread on the page, whichever pill is chosen. A reader
      // looking at their notes has not finished the bot discussions.
      D.el.cCount.textContent = String(((D.page && D.page.threads) || []).filter(t => !isResolved(t)).length);
    }

    // ---- Page chat on a project artifact page ---------------------------
    // Everywhere else Page chat is ONE conversation about the document in
    // front of you. Here the document came out of a project that already has
    // conversations, so the tab is that project's chat archive: which chat
    // this page is standing in, the rest of them, and the way between. What is
    // rendered underneath is unchanged — opening a past chat moves the page's
    // `session_id` and refills its `page_chat` with that chat's recent tail
    // (companion side), so the thread, the window, the composer and the
    // streaming all work exactly as they always did.

    // "3d", "2h", "now" — a chat list wants to say how stale a thing is in
    // the width of a chip, not to print a date nobody reads.
    //
    // NOT `relTime`, and deliberately not merged with it: that one writes
    // "3d ago" for a row in a list a reader is reading, and stops at days.
    // This one is a chip and has to fit, so it drops the word and keeps going
    // into months and years. Two audiences, two vocabularies; folding them
    // together would change what one of the two screens says.
    function shortAge(iso) {
      const t = Date.parse(String(iso || ''));
      if (!t) return '';
      const s = Math.max(0, (Date.now() - t) / 1000);
      if (s < 90) return 'now';
      if (s < 3600) return Math.round(s / 60) + 'm';
      if (s < 86400) return Math.round(s / 3600) + 'h';
      if (s < 86400 * 30) return Math.round(s / 86400) + 'd';
      if (s < 86400 * 365) return Math.round(s / (86400 * 30)) + 'mo';
      return Math.round(s / (86400 * 365)) + 'y';
    }

    // A directory with three familiar names in it is a hint, never a licence:
    // what hangs off a yes here is a bridge spawned with that folder as its
    // workspace, writing sessions into it. So it is asked once, in words, and
    // a no is kept as firmly as a yes.
    //
    // Since Phase 2 a yes also buys the bots an EDIT permission — scoped to
    // that one project's folder — and a question that did not say so would be
    // asking for consent to something else. So the card says it, in the
    // sentence the reader is agreeing to. An already-confirmed root is not
    // asked again (SPEC.md Phase 2): the answer stands, and the new wording is
    // for the next council the reader opens.
    function leftAloneHtml() {
      const p = D.project;
      if (!p) return '';
      return `<div class="card confirmroot">
        <p class="confirmp">You said <code class="rootpath">${esc(p.root)}</code> is not your council, so Discuss is leaving this page alone. Nothing here will be changed.</p>
      </div>`;
    }

    function confirmRootHtml() {
      const p = D.project;
      if (!p) return '';
      return `<div class="card confirmroot">
        <div class="confirmq">Is this your council?</div>
        <p class="confirmp">This page is a file inside <code class="rootpath">${esc(p.root)}</code> — a folder that looks like a botference workspace.</p>
        <p class="confirmp">Say yes and the chat behind this page becomes the real chat of project <b>${esc(p.project_title || p.project_id)}</b>, filed in that workspace beside all its others — and the bots may edit that project&rsquo;s files when you ask them to. Nothing outside <code class="rootpath">projects/${esc(p.project_id)}/</code> is ever writable. Asked once per folder.</p>
        <div class="confirmacts">
          <button class="pbtn yes" data-act="root-yes" type="button">Yes, that is my council</button>
          <button class="pbtn no" data-act="root-no" type="button">No, leave this page alone</button>
        </div></div>`;
    }

    // ---- the draft behind a page of the reader's own site ----------------
    // The reader is looking at their own post, rendered by `jekyll serve` on
    // localhost. The thing worth editing is the markdown it came from, and the
    // whole of what this card does is SAY SO — which file the bots are about
    // to edit, or why the companion cannot tell.
    //
    // Three states, one card:
    //   unconfirmed  the repo has been declared but not vouched for. The
    //                question, in the same words and for the same reason the
    //                council-root card asks it: a yes spawns a child with that
    //                directory writable.
    //   mapped       the source file, named. This is the reassurance the
    //                feature lives or dies on — a reader about to ask for a
    //                rewrite wants to know WHICH file is about to change.
    //   unmapped     the companion could not work out which markdown renders
    //                at this address, and says why. Nothing is writable, and
    //                the page is an ordinary web page that can still be
    //                discussed.
    //
    // There is no publish button, and its absence is the design: the reader's
    // website repository is theirs, Discuss never commits or pushes in it, and
    // the card says that out loud so nobody goes looking for the button.
    function blogHtml() {
      const b = D.blog;
      if (!b) return '';
      const repo = String(b.root || '');
      if (rootAnswer(b) === 'no') return '';        // asked once, answered no, never again
      if (rootAnswer(b) === 'unasked') {
        return `<div class="card confirmroot blogroot">
          <div class="confirmq">Is this your site?</div>
          <p class="confirmp">This page ${b.same_file ? 'is a file in' : 'is being served from'} <code class="rootpath">${esc(repo)}</code>${
            b.rel ? ` — ${b.same_file ? 'the file itself is' : 'rendered from'} <code class="rootpath">${esc(b.rel)}</code>` : ''}.</p>
          <p class="confirmp">Say yes and the bots may ${b.kind === 'jupyterbook'
            ? 'propose changes to that chapter and edit its images when you ask them to, in the notebook or MyST source rather than in the built page. '
              + (b.rebuild ? `After an accepted change the companion runs <code>${esc(b.rebuild)}</code> in the book.`
                : 'Nothing rebuilds the book for you: run <code>jupyter-book build .</code> yourself after accepting a change, or add a rebuild command to the site’s config row.')
              + ' They will never commit or push anything: you publish your book yourself.'
            : 'edit that post and its images when you ask them to, in the source rather than in the page. They will never commit or push anything: you publish your site yourself.'}</p>
          <div class="confirmacts">
            <button class="pbtn yes" data-act="blogroot-yes" type="button">Yes, that is my site</button>
            <button class="pbtn no" data-act="blogroot-no" type="button">No, leave this page alone</button>
          </div></div>`;
      }
      if (!b.source_path) {
        return `<div class="card blogsrc unmapped">
          <div class="blogline">No source file for this page</div>
          <div class="blognote">${esc(b.why || 'this address maps to no markdown in the repo')}</div>
          <div class="blognote">The bots can still discuss it — nothing here is writable.</div>
        </div>`;
      }
      // A page that IS its own source (an HTML explainer under assets/, an SVG
      // figure, a markdown file opened off the disk) says so differently: there
      // is no markdown three directories away and no render step to explain.
      // The line under the title is the same line either way — the path of the
      // file the bots will change — because that is the fact the reader needs.
      if (b.same_file) {
        return `<div class="card blogsrc samefile">
          <div class="blogline">Editing this file: <code class="blogpath" title="${esc(b.source_path)}">${esc(b.rel)}</code></div>
          <div class="blognote">This page is its own source — comments change the file you are
            looking at, and the tab reloads.${b.git_allowed ? '' : ' Nothing is ever committed or pushed — you publish it yourself.'}</div>
        </div>`;
      }
      // A chapter of a Jupyter Book: the source is a notebook (or MyST
      // markdown), and jupyter-book does not rebuild itself — so the card
      // says whether the companion runs the owner's rebuild command or the
      // reader has to rebuild by hand.
      if (b.kind === 'jupyterbook') {
        const rebuilt = b.rebuild
          ? `The book is rebuilt (<code>${esc(b.rebuild)}</code>) and this tab reloads when it is done.`
          : 'Rebuild the book yourself (<code>jupyter-book build .</code>) and reload to see an accepted change — no rebuild command is set for this book.';
        return `<div class="card blogsrc book">
          <div class="blogline">Editing the source: <code class="blogpath" title="${esc(b.source_path)}">${esc(b.rel)}</code></div>
          <div class="blognote">Comments here change the ${b.notebook ? 'notebook, one cell at a time' : 'MyST source'}, not the page. ${rebuilt}${
            b.git_allowed ? '' : ' Nothing is ever committed or pushed — you publish it yourself.'}</div>
        </div>`;
      }
      return `<div class="card blogsrc">
        <div class="blogline">Editing the source: <code class="blogpath" title="${esc(b.source_path)}">${esc(b.rel)}</code></div>
        <div class="blognote">Comments here change the markdown, not the page. Jekyll rebuilds and
          this tab reloads.${b.git_allowed ? '' : ' Nothing is ever committed or pushed — you publish it yourself.'}</div>
      </div>`;
    }

    // How many comment threads a "send review" would actually send: the OPEN
    // ones. (workspace.openThreads applies the same rule server-side and is
    // the authority; this count exists so the button can say the number before
    // anything is sent, and so it can be disabled honestly when it is zero.)
    // (…and not the ADDRESSED ones either: a thread a bot has already replied
    // into is sitting under "Ready for review" waiting on the reader, and
    // sending it again would ask for work that has been reported. Re-sending
    // after a round is precisely what that state exists to prevent.)
    const openThreadCount = () =>
      (((D.page && D.page.threads) || []).filter(t =>
        t && !isResolved(t) && !isAddressed(t) && (t.msgs || []).length)).length;

    // Obsidian-export for a margin review: everything the reader wrote down
    // the side of the draft, handed over in one click and worked through one
    // comment per turn, without retyping any of it.
    //
    // Placement, three times decided. It is on the CHAT tab and not on Comments
    // where the threads are, because the chat is where the round OPENS (the
    // preamble) and where its receipt is: the answers now land in the threads,
    // but a button whose click showed nothing at all on the tab you are looking
    // at is a button that seems not to have worked. And it sits in its OWN row
    // rather than as a third control in the archive bar — partly because three
    // buttons do not fit across a drawer that is often 320px wide, and partly
    // because it is not a chat control at all: the bar says which conversation
    // you are in, and this says something about the DOCUMENT.
    //
    // And it is PINNED TO THE BOTTOM of the pane, directly above the composer,
    // rather than sitting at the top of it (2026-09-02). At the top it was at
    // the top of the SCROLL, which on a chat of any length means the reader has
    // to scroll away from what they are reading to find the button — and the
    // button's whole argument is that it saves them work. The foot is sticky:
    // it is the last thing in the scrolling part of the pane, so at the bottom
    // of the chat it sits where it always sat, and everywhere else it holds
    // against the pane's own bottom edge. One copy, one place, always in view.
    //
    // On EVERY page that can carry comments, not only on a draft. An article,
    // a PDF on the web, a PDF on this machine: the reader has margins there
    // too, and the round underneath was always keyed on the page rather than
    // on the project. What changes off a draft is what the round asks for —
    // answers rather than edits, and a wrap-up at the end (the server picks the
    // wording; see /send-review). The one page that still shows nothing is an
    // artifact under a council root nobody has vouched for yet: the
    // confirmation card is the only thing that should be asking anything there.
    function reviewHtml() {
      if (D.project && !isYes(D.project)) return '';
      // A page that cannot carry comments has no review to send — but it still
      // has a chat, and still every reason to be able to start a fresh one.
      if (!CAPS.highlights) {
        const solo = newChatBtnHtml() + councilBtnHtml();
        return solo
          ? `<div class="reviewrow">${solo}</div>` + newChatConfirmHtml() + newChatListHtml()
          : '';
      }
      const r = D.review;
      const n = openThreadCount();
      // what the button may honestly promise: edits only where there is a
      // draft to edit, which is a confirmed project artifact and nowhere else
      const editable = !!(D.project && isYes(D.project));
      const inner = actMode(r) === 'busy'
        ? `<span class="rvnote busy">handing ${n} comment${n === 1 ? '' : 's'} to the bots…</span>`
        : actMode(r) === 'confirm'
          ? `<span class="rvq">send ${n} open comment${n === 1 ? '' : 's'} to the bots?</span>
             <button class="rebtn yes" data-act="review-yes" type="button">yes</button>
             <button class="rebtn" data-act="review-no" type="button">no</button>`
          : `<button class="archsend" data-act="send-review" type="button"
               title="${esc(n
                 ? (editable
                   ? `hand all ${n} open comment${n === 1 ? '' : 's'} on this page to the bots — one turn each, answered in the threads`
                   : `hand all ${n} open comment${n === 1 ? '' : 's'} on this page to the bots — one turn each, answered in the threads, then a wrap-up in page chat`)
                 : 'nothing to send yet — this page has no open comments. Highlight a passage and comment on it first.')}"${n ? '' : ' disabled'}>send review${n ? ` (${n})` : ''}</button>`
            + makeArtifactBtnHtml()
            + publishBtnHtml()
            + newChatBtnHtml()
            + councilBtnHtml()
            + (actMode(r) === 'failed' ? `<span class="rvnote err">${esc(r.err)}</span>`
              : actMode(r) === 'done' && r.note ? `<span class="rvnote note">${esc(r.note)}</span>` : '');
      return `<div class="reviewrow${actMode(r) === 'confirm' ? ' confirm' : ''}">${inner}</div>`
        + makeArtifactConfirmHtml() + publishConfirmHtml() + newChatConfirmHtml()
        + newChatListHtml() + artifactsHtml()
        + publishedHtml();
    }

    // ---- continue in council --------------------------------------------
    //
    // A page chat that turned into an idea of the reader's own — a blog post,
    // a project — is stranded on the page it started on: page chats live in
    // the companion's workspace and never show up in the council. This is the
    // one button that carries it across. The companion COPIES the chat and the
    // margin comments into the council as a new chat (with the page's title
    // and address at the top), and the council opens on it in a new tab.
    //
    // No confirm, unlike its neighbours: nothing here is lost or spent. The
    // page keeps its chat and comments, no bot is summoned (both bots pick the
    // conversation up on the reader's first message in the council), and a
    // second click with nothing new said hands back the same council chat.
    //
    // Owner-only (it writes into the reader's council), and not on a project
    // artifact page, whose chat already IS a council chat.
    const canContinue = () => !!D.owner && !(D.project && isYes(D.project))
      && !!D.page && (((D.page.page_chat || []).some(m => m && m.text && m.kind !== 'tools'))
        || (D.page.threads || []).length > 0);
    // the council copy this page already has, if any — newest last
    const lastCopy = () => {
      const c = D.page && Array.isArray(D.page.council_copies) ? D.page.council_copies : [];
      return c.length ? c[c.length - 1] : null;
    };

    function councilBtnHtml() {
      if (!canContinue()) return '';
      const C = D.council;
      const prior = lastCopy();
      const link = C.url || (prior && prior.url) || '';
      return `<button class="archsend tocouncil" data-act="continue-council" type="button"
          title="copy this chat and your margin comments into the council as a chat of your own, and open it there — this page keeps its chat"${
        actMode(C) === 'busy' ? ' disabled' : ''}>continue in council ↗</button>`
        + (actMode(C) === 'busy' ? '<span class="rvnote busy">copying to the council…</span>'
          : actMode(C) === 'failed' ? `<span class="rvnote err">${esc(C.err)}</span>`
          : link ? `<span class="rvnote note">${C.url
              ? (C.reused ? 'already in the council' : `copied${C.where ? ` to ${esc(C.where)}` : ''}`) + ' — '
              : 'in the council: '}<a href="${esc(link)}" target="_blank" rel="noopener">open ↗</a></span>`
          : '');
    }

    async function continueInCouncil() {
      const C = D.council;
      if (!canActMove(C, 'go')) return;
      actMove(C, 'go');
      render();
      const a = await cb('onContinueInCouncil')();
      if (!a || !a.ok) {
        actMove(C, 'failed', (a && a.error) || 'the companion did not answer');
      } else {
        actMove(C, 'done');
        C.url = a.url || '';
        C.reused = !!a.reused;
        C.where = a.project_title || (a.project_id ? a.project_id : 'the Inbox');
        // The click is still the reader's (one quick local round trip), so the
        // new tab normally opens. If the browser blocks it anyway, the "open ↗"
        // link beside the button is the same address.
        if (C.url) { try { window.open(C.url, '_blank', 'noopener'); } catch { /* the link is there */ } }
      }
      render();
    }

    // ---- a fresh chat, here, keeping the comments -------------------------
    //
    // The reader's only way out of a page chat that had gone wrong used to be
    // deleting the page — which deletes the margins with it. That is a bad
    // trade and people made it anyway, because the alternative was arguing with
    // a bot that had decided what the page said three turns ago.
    //
    // So: one quiet button on the dock, next to the others. The chat is set
    // ASIDE, never destroyed (the companion moves it into the page's own chat
    // archive), the comments are not touched at all, and the next thing typed
    // here starts a genuinely new conversation.
    //
    // NOT on a project artifact page. There the archive bar at the top of the
    // pane is already this control, with the council's own chats behind it, and
    // a second one would offer a different archive for the same question.
    const pageArchive = () =>
      ((D.page && Array.isArray(D.page.chat_archive)) ? D.page.chat_archive : []);
    const canNewChat = () => !!D.owner && !(D.project && isYes(D.project));

    function newChatBtnHtml() {
      if (!canNewChat()) return '';
      const N = D.newchat;
      if (N.mode === 'confirm') return '';
      const n = pageArchive().length;
      const busy = newChatBusy(N);
      const shown = N.mode === 'reading' || N.mode === 'list' || N.mode === 'opening';
      return `<button class="archsend newchat" data-act="page-chat-new" type="button"
          title="set this chat aside and start a fresh one — your comments stay, and the old chat is kept"${
        busy ? ' disabled' : ''}>+ new chat</button>`
        + (n ? `<button class="archsend newchatarch" data-act="page-chat-arch" type="button"
            aria-expanded="${shown ? 'true' : 'false'}"
            title="${esc(`${n} chat${n === 1 ? '' : 's'} set aside on this page`)}"${
          busy ? ' disabled' : ''}>archive ${shown ? '▴' : '▾'}</button>` : '')
        + (N.mode === 'starting' ? '<span class="rvnote busy">starting a fresh chat…</span>'
          : N.mode === 'opening' ? '<span class="rvnote busy">opening that chat…</span>' : '')
        + (N.err ? `<span class="rvnote err">${esc(N.err)}</span>` : '');
    }

    // One step, inline, and it says what survives — because the fear this
    // button has to answer is "am I about to lose my comments?", and the answer
    // is no.
    function newChatConfirmHtml() {
      const N = D.newchat;
      if (N.mode !== 'confirm' || !canNewChat()) return '';
      return `<div class="reviewrow confirm ncrow">
        <span class="rvq">start a fresh chat here? your comments stay; the old chat is kept in the archive</span>
        <button class="rebtn yes" data-act="page-chat-new-yes" type="button">yes</button>
        <button class="rebtn no" data-act="page-chat-new-no" type="button">no</button>
      </div>`;
    }

    // The way back. Same list, same rows, same look as a project's archive —
    // newest first, because the chat you want back is almost always the last
    // one you put down.
    function newChatListHtml() {
      const N = D.newchat;
      if ((N.mode !== 'reading' && N.mode !== 'list' && N.mode !== 'opening') || !canNewChat()) return '';
      let body;
      if (N.mode === 'reading') body = `<div class="archnote">reading this page&rsquo;s chats…</div>`;
      else if (N.err) body = `<div class="archnote err">${esc(N.err)}</div>`;
      else if (!N.list || !N.list.length) body = `<div class="archnote">no chats set aside here yet</div>`;
      else {
        body = N.list.slice().reverse().map(row => {
          const name = row.title || row.first || 'an empty chat';
          return `<button class="archrow${N.mode === 'opening' && N.index === row.index ? ' busy' : ''}"
            data-act="page-chat-open" data-index="${row.index}" type="button"${
            newChatBusy(N) ? ' disabled' : ''}>
            <span class="at">${esc(name)}</span>
            <span class="ax">${esc(shortAge(row.archived_at))}${
            row.count ? ` · ${row.count}` : ''}</span></button>`;
        }).join('');
      }
      return `<div class="archlist pagearch">${body}</div>`;
    }

    // ---- publish -----------------------------------------------------------
    //
    // The last step, and the only one in this drawer that puts anything on the
    // public internet: this artifact, copied into the reader's own website
    // repository, committed and pushed, and their host rebuilds. On a project
    // artifact page and nowhere else — an article on somebody else's site is
    // not the reader's to publish, and a page with no file behind it has
    // nothing to copy.
    //
    // The sentence names the ADDRESS. "Publish" alone is a word about a
    // process; "publish to https://angadh.com/lff/?" is a statement about
    // where a thing the reader wrote is about to be readable by anybody, which
    // is the only fact that matters before pressing it.
    const publishTarget = () => (D.project && D.project.publish) || null;

    function publishBtnHtml() {
      if (!D.owner || !D.project || !isYes(D.project)) return '';
      const P = D.publish;
      if (actMode(P) === 'confirm') return '';
      const t = publishTarget();
      const busy = actMode(P) === 'busy' ? '<span class="rvnote busy">publishing…</span>' : '';
      return `<button class="archsend pubbtn" data-act="publish" type="button"
          title="${esc(t
            ? `copy this page into your website (${t.url}), commit it${t.push === false ? '' : ' and push'}`
            : 'publish target not set up — add it to config.json')}"${
        t && actMode(P) !== 'busy' ? '' : ' disabled'}>publish</button>${busy}${
        actMode(P) === 'failed' ? `<span class="rvnote err">${esc(P.err)}</span>` : ''}`;
    }

    function publishConfirmHtml() {
      const P = D.publish;
      const t = publishTarget();
      if (actMode(P) !== 'confirm' || !t || !D.owner) return '';
      return `<div class="reviewrow confirm pubrow">
        <span class="rvq">publish to <b>${esc(t.url)}</b>? This makes the page public.</span>
        <button class="rebtn yes" data-act="publish-yes" type="button">Publish</button>
        <button class="rebtn no" data-act="publish-no" type="button">No</button>
      </div>`;
    }

    // …and afterwards, the address itself. A publish whose only trace was a
    // line that scrolled away would leave the reader with no way to find the
    // page they just put on the internet.
    function publishedHtml() {
      if (!D.owner) return '';
      const p = (D.page && D.page.published) || null;
      if (!p || !p.url) return '';
      return `<div class="artstrip pubstrip"><div class="artrow">
        <span class="artname">published${p.at ? ' \u00b7 ' + esc(shortAge(p.at)) : ''}${
        p.pushed === false ? ' (committed, not pushed)' : ''}</span>
        <a class="artopen" href="${esc(p.url)}" target="_blank" rel="noopener">${esc(p.url)}</a>
      </div></div>`;
    }

    // ---- make artifact ---------------------------------------------------
    //
    // The other thing to do with a page you have been through with a pen: have
    // something MADE of it. The brochure becomes a planner, the paper becomes a
    // summary sheet — one HTML page in the project this page is filed in,
    // written by one bot in that project's own folder, and thereafter a project
    // artifact page in its own right (the editable register, the archive bar,
    // send review) because of where it lives and nothing else.
    //
    // Filed FIRST, always. The write scope is a project folder, so a page filed
    // nowhere has nowhere for the file to go — and rather than making the
    // button do the filing too (two acts behind one click, one of which writes
    // in the reader's council) it is plainly disabled and says where the other
    // button is.
    const filedProjects = () => (D.projects.filed || []).filter(f => f && f.root && f.id);

    function makeArtifactBtnHtml() {
      if (!D.owner) return '';
      const A = D.artifact;
      if (actMode(A) === 'confirm') return '';
      const filed = filedProjects();
      const busy = actMode(A) === 'busy'
        ? '<span class="rvnote busy">asking for the page…</span>' : '';
      return `<button class="archsend mkart" data-act="make-artifact" type="button"
          title="${esc(filed.length
            ? 'have the bots make a page out of this one — your comments, the chat and whatever you ask for — and put it in the project'
            : 'file this page in a project first — the folder button in the header')}"${
        filed.length && actMode(A) !== 'busy' ? '' : ' disabled'}>make artifact</button>${busy}${
        actMode(A) === 'failed' ? `<span class="rvnote err">${esc(A.err)}</span>`
          : actMode(A) === 'done' && A.note ? `<span class="rvnote note">${esc(A.note)}</span>` : ''}`;
    }

    // The confirm: one line of what it should be, and — where the page is filed
    // in more than one project — which project it goes in. Inline and one step,
    // like every other confirm in this drawer.
    function makeArtifactConfirmHtml() {
      const A = D.artifact;
      if (actMode(A) !== 'confirm' || !D.owner) return '';
      const filed = filedProjects();
      const names = filed.map(f => {
        const known = (D.projects.list || []).find(p => p.root === f.root && p.id === f.id);
        return { ...f, title: (known && known.title) || f.id };
      });
      const pick = names.length > 1
        ? `<select class="mkpick" data-role="artifact-project">${names.map(f =>
          `<option value="${esc(f.root)} ${esc(f.id)}"${
            f.root === A.root && f.id === A.id ? ' selected' : ''}>${esc(f.title)}</option>`).join('')}</select>`
        : '';
      return `<div class="reviewrow confirm mkrow">
        <input class="mkbrief" type="text" data-role="artifact-brief"
          placeholder="what should it be? e.g. a planner of what to watch and when, with costs"
          value="${esc(A.brief || '')}">
        ${pick}
        <button class="rebtn yes" data-act="make-artifact-yes" type="button">Make it</button>
        <button class="rebtn no" data-act="make-artifact-no" type="button">No</button>
      </div>`;
    }

    // What has been made, as links. One row per artifact: what it is called,
    // the way into it, and when it was made. `file://` in a new tab — the file
    // is on this machine and the extension attaches to it there, which is the
    // whole point of putting it in the project folder.
    function artifactsHtml() {
      // owner-only, like everything else here that names a path on this
      // machine: a `file://` link is no use to a guest and the absolute path
      // of somebody's council is nobody else's business over a tunnel
      if (!D.owner) return '';
      const rows = (D.page && Array.isArray(D.page.artifacts) ? D.page.artifacts : [])
        .filter(a => a && a.root && a.rel);
      if (!rows.length) return '';
      return `<div class="artstrip">${rows.map(a => {
        const name = String(a.rel).split('/').pop();
        const abs = String(a.root).replace(/\/$/, '') + '/' + String(a.rel);
        const href = 'file://' + abs.split('/').map(encodeURIComponent).join('/');
        return `<div class="artrow">
          <span class="artname" title="${esc(abs)}">${esc(name)}</span>
          <a class="artopen" href="${esc(href)}" target="_blank" rel="noopener">open</a>
          <span class="artwhen">${esc(a.at ? shortAge(a.at) : '')}</span>
        </div>`;
      }).join('')}</div>`;
    }

    function archiveHtml() {
      const p = D.project;
      if (!p || !isYes(p)) return '';
      const a = D.archive;
      const now = (D.page && D.page.session_title)
        || (D.page && D.page.session_id ? 'this chat' : '');
      const bar = `<div class="archbar">
        <button class="archpick" data-act="arch-list" type="button" aria-expanded="${D.picking ? 'true' : 'false'}"
          title="the chats in project ${esc(p.project_title || p.project_id)}">
          <span class="archnow">${esc(now || 'new chat')}</span><span class="chev">${D.picking ? '▴' : '▾'}</span></button>
        <button class="archnew" data-act="arch-new" type="button"
          title="start a new chat in this project"${a.busy ? ' disabled' : ''}>+ new</button>
      </div>`;
      if (!D.picking) return bar;
      let body;
      if (isLoading(a)) body = `<div class="archnote">reading this project&rsquo;s chats…</div>`;
      else if (a.err) body = `<div class="archnote err">${esc(a.err)}</div>`;
      else if (!a.list || !a.list.length) body = `<div class="archnote">no chats in this project yet</div>`;
      else {
        body = a.list.map(row => {
          const on = row.session_id === ((D.page && D.page.session_id) || a.current);
          return `<button class="archrow${on ? ' on' : ''}${a.busy === row.session_id ? ' busy' : ''}"
            data-act="arch-open" data-sid="${esc(row.session_id)}" type="button"${a.busy ? ' disabled' : ''}>
            <span class="at">${esc(row.title)}</span>
            <span class="ax">${esc(shortAge(row.updated_at || row.created_at))}</span></button>`;
        }).join('');
      }
      return bar + `<div class="archlist">${body}</div>`;
    }

    function renderChat() {
      // an unvouched-for council root has one thing on this tab and it is the
      // question — nothing else here is true until it is answered
      // …and a folder the reader said NO about has one line instead: the
      // page is left alone, which is what the next load of it does as well
      if (D.project && !isYes(D.project)) {
        D.el.chat.innerHTML = offlineHtml() + (rootAnswer(D.project) === 'no' ? leftAloneHtml() : confirmRootHtml());
        return;
      }
      // page chat on a confirmed artifact is the project's council chat, where
      // an untagged message is the room's, not a note
      const councilChat = !!(D.project && isYes(D.project));
      const msgs = (D.page && D.page.page_chat) || [];
      // A restored council chat opens on its tail, not its whole history.
      // Say so, in numbers, and hand over a link to the complete chat in the
      // council web UI — that is where a 400-message read belongs, not here.
      let restnote = '';
      const shown = msgs.filter(m => m && m.restored).length;
      if (D.project && D.page && D.page.session_id && shown) {
        // a chat opened before totals were stored has none — claim nothing
        const total = Number(D.page.session_total) || 0;
        const counts = total > shown ? ` — the last ${shown} of ${total} messages`
          : total ? ` — all ${shown} messages` : '';
        const base = String(D.project.council_web || 'http://localhost:4187').replace(/\/$/, '');
        restnote = `<div class="restnote">Restored council chat${counts}.
          <a href="${esc(base)}/?chat=${encodeURIComponent(D.page.session_id)}" target="_blank" rel="noopener">Open the full chat ↗</a></div>`;
      }
      const body = restnote + msgsHtml(PAGE_TARGET, msgs) + outboxHtml(PAGE_TARGET) + streamsHtml(PAGE_TARGET);
      const empty = D.project
        ? `<div class="empty"><b>A new chat in ${esc(D.project.project_title || D.project.project_id)}</b>Ask about this page — plain text goes to both bots, or tag one. It files with the project\u2019s other chats.</div>`
        : `<div class="empty"><b>Ask about this page</b>Anything at all — mention a bot to get an answer.</div>`;
      // The chat card is in two parts. Everything that scrolls is inside
      // `.chatbody`. The DOCK — the review/artifact row AND the composer, as one
      // opaque block — is the card's last child and sticks to the bottom of the
      // pane, so the box to type in is always in view and nothing in the list
      // is ever hidden under it (a sticky block takes its own room at the end,
      // so scrolling to the bottom shows the last message above the dock).
      // The row used to sit alone inside `.chatbody`: it floated over the
      // messages with the composer below the fold, and covered the offer
      // chips that end a bot's reply — the reader could not click "Start it".
      D.el.chat.innerHTML = offlineHtml() + warnHtml() + archiveHtml() + blogHtml()
        + projectTaskCardHtml() + taskCardHtml() + `<div class="card chatpane" data-thread="${PAGE_TARGET}" style="--author:${MY_COLOR}">
        <div class="chatbody">
          ${body ? `<div class="thread">${body}</div>` : empty}
          ${statusHtml(PAGE_TARGET)}
        </div>
        <div class="chatdock">
          ${(f => (f ? `<div class="chatfoot">${f}</div>` : ''))(reviewHtml())}
          ${composerHtml(PAGE_TARGET, 'Ask about this page\u2026', '', councilChat ? COUNCIL_HINT : CHAT_HINT, true)}
        </div>
      </div>`;
    }

    // ---- archive actions -------------------------------------------------
    async function loadArchive() {
      if (!canLoadMove(D.archive, 'ask')) return;
      loadMove(D.archive, 'ask'); D.archive.err = '';
      render();
      const r = await cb('onProjectSessions')();
      if (r && r.ok) {
        D.archive.list = r.sessions || [];
        D.archive.current = r.current || null;
        loadMove(D.archive, 'got');
      } else {
        loadMove(D.archive, 'lost', (r && r.error) || 'the companion did not answer');
      }
      render();
    }
    // Opening a past chat, or starting a fresh one (sid null). The list is
    // dropped afterwards rather than patched: the companion has just changed
    // which session is current, and re-asking is one cheap call against
    // guessing.
    async function openSession(sid) {
      if (D.archive.busy) return;
      D.archive.busy = sid || 'new';
      D.archive.err = '';
      render();
      const r = await cb('onOpenSession')(sid || null);
      D.archive.busy = '';
      if (r && r.ok) {
        D.picking = false;
        D.archive.list = null;
        D.archive.current = r.session_id || null;
        leaveChat();
      } else {
        D.archive.err = (r && r.error) || 'could not open that chat';
      }
      render();
    }

    // Everything the PREVIOUS chat left on this tab goes with it. A pending
    // send, a half-streamed answer, a "queued…" line and a spinner all belong
    // to the conversation that is no longer here, and leaving any of them
    // hanging over the new one would be a lie about which chat they came from.
    // Shared by the project archive bar and by "+ new chat" on every other
    // page: one gesture, two doors into it, and the clearing must not be able
    // to drift between them.
    function leaveChat() {
      delete D.outbox[PAGE_TARGET];
      delete D.notes[PAGE_TARGET];
      moveTurn(PAGE_TARGET, 'end');
      for (const k of Object.keys(D.streams)) {
        if (D.streams[k].target === PAGE_TARGET) delete D.streams[k];
      }
      moveMsgWindow(PAGE_TARGET, 'reset');   // a chat just opened shows its newest stretch
      if (D.edit && D.edit.target === PAGE_TARGET) moveEdit('leave');   // …and edits nothing of the old one
      D.land = PAGE_TARGET;             // …and is read from its newest message
      D.tab = 'chat';
    }

    // ---- "+ new chat" on an ordinary page ---------------------------------
    // The same three moves as openSession, against the page's own archive
    // rather than a council project's: set the chat aside, clear what the old
    // one left behind, and let the record reload put the empty state up.
    // THE one function that changes D.ime (imeMove refuses the illegal moves)
    function moveIme(move, el) {
      D.ime = imeMove(D.ime, move, el);
      return D.ime;
    }
    // THE one function that changes D.newchat (newChatMove refuses the
    // illegal moves).
    function moveNewChat(move, arg) {
      D.newchat = newChatMove(D.newchat, move, arg);
      return D.newchat;
    }
    async function startPageChat() {
      if (D.newchat.mode !== 'confirm') return;
      moveNewChat('start');
      render();
      const r = await cb('onPageChatNew')();
      if (r && r.ok) {
        moveNewChat('done');            // the archive has one more in it now
        leaveChat();
      } else {
        moveNewChat('failed', (r && r.error) || 'could not start a fresh chat here');
      }
      render();
    }

    async function loadPageArchive() {
      render();
      const r = await cb('onPageChatArchive')();
      if (r && r.ok) moveNewChat('read', r.archive || []);
      else moveNewChat('unread', (r && r.error) || 'the companion did not answer');
      render();
    }

    // Opening one back up. A SWAP at the companion's end — the chat being left
    // is filed in the same motion — so this is never a way of losing the one
    // you are in.
    async function openPageChat(index) {
      if (D.newchat.mode !== 'list' || !Number.isInteger(index) || index < 0) return;
      moveNewChat('open', index);
      render();
      const r = await cb('onPageChatOpen')(index);
      if (r && r.ok) {
        moveNewChat('done');
        leaveChat();
      } else {
        moveNewChat('failed', (r && r.error) || 'could not open that chat');
      }
      render();
    }
    // The preamble comes back as an ordinary message in the pane (the companion
    // appends it and content.js reloads the record), so there is nothing to
    // render here but the outcome line — what went, what did not, and whether
    // the bots were actually summoned — plus one thing the round needs that a
    // typed message never did: a QUEUED marker on every thread with a turn
    // coming.
    //
    // Those markers are each thread's own turn in 'waiting', so a round of
    // twelve renders as twelve cards each saying it is waiting rather than as
    // twelve spinners stacked on the page chat. Each moves on exactly as any
    // wait does: that thread's own turn-start, or a refetch whose record says
    // its turn is running or gone (setTurns).
    async function sendReview() {
      const r = D.review;
      if (!canActMove(r, 'start')) return;
      actMove(r, 'start');
      render();
      const a = await cb('onSendReview')();
      if (!a || !a.ok) {
        actMove(r, 'failed', (a && a.error) || 'the companion did not answer');
      } else if (!a.queued && a.reason) {
        // agents off, or a guest's budget: the review IS posted, only the bots
        // are withheld — say which of the two happened
        actMove(r, 'done', `sent ${a.sent} comment${a.sent === 1 ? '' : 's'} — but ${a.reason}`);
      } else {
        for (const id of a.threads || []) {
          if (!canTurnMove(D.turns[id], 'wait')) continue;   // this one is already under way
          delete D.notes[id];
          moveTurn(id, 'wait', { text: 'queued in this review round…' });
        }
        // off a draft the round has one more step, and the receipt says so —
        // otherwise the wrap-up arriving in page chat looks like a bot going
        // off on its own
        const tail = (D.project && isYes(D.project)) ? '' : ', then a wrap-up in the chat';
        actMove(r, 'done', a.omitted
          ? `sent ${a.sent} of ${a.total} comments — one turn each; send review again for the other ${a.omitted}`
          : `sent ${a.sent} comment${a.sent === 1 ? '' : 's'} — one turn each, answered in the threads${tail}`);
      }
      // The round OPENS in page chat (the preamble is the last thing in the
      // pane) and the answers land on Comments. Landing here, where the button
      // is: the outcome line and the preamble are both on this tab, the tab
      // strip's own count says when the threads start moving, and a click is
      // all it takes to go and watch.
      D.tab = 'chat';
      paintTabs();
      render();
      if (D.el && D.el.chat) D.el.chat.scrollTop = D.el.chat.scrollHeight;
    }

    // "Make it." One turn, on the project's own lane, and the reader watches it
    // in the footbar like any other turn — so there is nothing to render here
    // but the outcome line, exactly as with a review.
    async function makeArtifact() {
      const A = D.artifact;
      if (!canActMove(A, 'start')) return;
      const box = D.shadow.querySelector('.mkbrief');
      const sel = D.shadow.querySelector('[data-role="artifact-project"]');
      if (box) A.brief = box.value || '';
      if (sel && sel.value) {
        const [root, ...rest] = String(sel.value).split(' ');
        A.root = root; A.id = rest.join(' ');
      }
      actMove(A, 'start');
      render();
      const a = await cb('onMakeArtifact')(A.root, A.id, A.brief);
      if (!a || !a.ok) {
        actMove(A, 'failed', (a && a.error) || 'the companion did not answer');
      } else if (!a.queued && a.reason) {
        actMove(A, 'done', a.reason);
      } else {
        A.brief = '';
        actMove(A, 'done', `asked ${a.route === '@codex' ? 'codex' : 'claude'} — the page appears in this project when it is written`);
      }
      D.tab = 'chat';
      paintTabs();
      render();
      if (D.el && D.el.chat) D.el.chat.scrollTop = D.el.chat.scrollHeight;
    }

    // Publishing, which is a copy, a commit and a push (server.mjs POST
    // /publish). It can half-succeed — committed but not pushed, when the
    // laptop is off a network — and the drawer says which of the two happened
    // rather than one word for both, because they need different things doing
    // about them.
    async function doPublish() {
      const P = D.publish;
      if (!canActMove(P, 'start')) return;
      actMove(P, 'start');
      render();
      const r = await cb('onPublish')((publishTarget() || {}).name || '');
      if (!r || !r.ok) {
        actMove(P, 'failed', (r && r.error) || 'the companion did not answer');
      } else if (r.error) {
        // the commit stands; the push is what failed, and git's own words are
        // the only useful account of why
        actMove(P, 'failed', `committed, but not pushed \u2014 ${r.error}`);
      } else {
        // the address itself is drawn from the page record (publishedHtml)
        actMove(P, 'done');
      }
      render();
    }

    // Starting a project, from the picker or from a bot's offer. It is the one
    // act in this drawer that writes inside the reader's council, so it is the
    // one act that says what it made: the chip goes to "done" and the header's
    // filed line lights, because the page is filed in it as well.
    async function createProject(title, root, why) {
      const want = String(title || '').trim();
      if (!want) { D.projects.err = 'give the project a name'; paintProjPick(); return; }
      D.projects.busy = 'new';
      D.projects.err = '';
      if (popIs('projects')) paintProjPick();
      render();
      let r = null;
      try { r = await cb('onCreateProject')(want, root || '', why || ''); }
      catch (e) { D.projects.err = (e && e.message) || 'could not start that project'; }
      D.projects.busy = '';
      if (r && r.filed) {
        D.projects.filed = r.filed;
        D.projects.list = null;        // there is one more of them now
        D.projects.newOpen = false;
        D.projects.started = (D.projects.started || []).concat([want]);
        if (popIs('projects')) closeProjPick();
      } else if (popIs('projects')) paintProjPick();
      paintFiled();
      render();
    }

    async function answerRoot(yes) {
      const r = await cb('onConfirmRoot')(!!yes);
      if (!r || !r.ok) { D.archive.err = (r && r.error) || 'the companion did not answer'; render(); return; }
      // the companion's own word for what it stored, through the one setter
      if (D.project && !setRootAnswer(D.project, r.state)) setRootAnswer(D.project, yes ? 'yes' : 'no');
      paintProject();
      render();
    }

    // The same answer about a blog repo, and the same two outcomes: a yes and
    // the bots may edit that post; a no and the card never comes back. Kept
    // beside answerRoot rather than folded into it — they are one gesture
    // about two different kinds of folder, and the day one of them grows a
    // condition it must not silently grow on the other.
    async function answerBlogRoot(yes) {
      const r = await cb('onConfirmBlogRoot')(!!yes);
      if (!r || !r.ok) { D.archive.err = (r && r.error) || 'the companion did not answer'; render(); return; }
      if (D.blog && !setRootAnswer(D.blog, r.state)) setRootAnswer(D.blog, yes ? 'yes' : 'no');
      paintProject();
      render();
    }

    // ---- the Pages view -------------------------------------------------
    // The plugin's own history: every page the companion has a record for,
    // browsable from inside the drawer instead of from the council. It is not
    // a third tab — it replaces the whole body (tabs included) and comes back
    // with the ← Back button, because it is about OTHER pages while the tabs
    // are about this one.
    function hostOf(u) {
      // A local PDF is filed under a content hash (bfp-pdf://text/… for its
      // words, bfp-pdf://sha256/… for a scan's bytes), whose "hostname" names
      // an algorithm, not a place. Say where it came from.
      if (/^bfp-pdf:/i.test(String(u || ''))) return 'local pdf';
      if (/^bfp-book:/i.test(String(u || ''))) return 'book';
      try { return new URL(String(u)).hostname.replace(/^www\./, ''); } catch { return ''; }
    }
    // content.js owns normUrl (it must agree with the background and the
    // companion); without it, fall back to a plain string compare.
    function sameUrl(a, b) {
      if (!a || !b) return false;
      const n = typeof opts.normUrl === 'function' ? opts.normUrl : String;
      return n(a) === n(b);
    }
    // Two names for the same page: the address content.js is running on, and
    // the url on the record the companion answered with. They agree in the
    // browser; in the harness only the record does, so accept either.
    const isCurrentUrl = u =>
      sameUrl(u, opts.currentUrl) || sameUrl(u, D.page && D.page.url);

    // A row's crystal runs straight away in the remembered mode, so the row
    // has to SAY which one that is — the chooser lives on the header's crystal.
    const EXPORT_ROW_TIP = () => 'Export this page to Obsidian (' +
      (D.exportMode === 'comments' ? 'my notes only' : 'my notes and the agents\' replies') + ')';

    // ---- the archive, sliced ---------------------------------------------
    // Two filters over one list, and they combine: a KIND (what sort of
    // document it is, which the companion knows because the adapter declared
    // it) and a TAG (what the reader filed it under). Neither is a search box:
    // both are chips, because the whole point is to answer "where are my
    // papers" in one click.
    const matchesFilter = p =>
      (!D.pages.kind || kindOfRow(p) === D.pages.kind) &&
      (!D.pages.tag || tagsOfRow(p).some(t => t.toLowerCase() === D.pages.tag.toLowerCase()));
    const shownPages = () => (D.pages.list || []).filter(matchesFilter);

    // A chip is drawn for a kind the archive actually contains — plus, always,
    // whichever one is selected, so a filter can never strand the reader with
    // no way back out of it.
    function kindChips(list) {
      const counts = new Map();
      for (const p of list) {
        const k = kindOfRow(p);
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      const kinds = KINDS.filter(([k]) => counts.has(k) || D.pages.kind === k);
      if (kinds.length < 2) return '';   // one kind is not a choice
      const chip = (kind, label, n) =>
        `<button class="fchip${D.pages.kind === kind ? ' on' : ''}" type="button"
           data-act="filter-kind" data-kind="${esc(kind)}"
           ${D.pages.kind === kind ? 'aria-pressed="true"' : 'aria-pressed="false"'}
           >${esc(label)}${n == null ? '' : `<span class="fn">${n}</span>`}</button>`;
      return `<div class="fkinds" role="group" aria-label="Filter by kind">`
        + chip('', 'All', list.length)
        + kinds.map(([k, label]) => chip(k, label, counts.get(k) || 0)).join('')
        + `</div>`;
    }

    // The tags in use across the whole archive, so the rail is stable as the
    // list filters underneath it — a tag that vanished the moment you clicked
    // it would be a rail you could only use once.
    function tagRail(all) {
      const tags = knownTags(all);
      if (!tags.length) return '';
      return `<div class="ftags" role="group" aria-label="Filter by tag">`
        + tags.map(t => `<button class="tchip${D.pages.tag.toLowerCase() === t.toLowerCase() ? ' on' : ''}"
             type="button" data-act="filter-tag" data-tag="${esc(t)}" style="--th:${tagHue(t)}"
             title="Only pages tagged ${esc(t)}">${esc(t)}</button>`).join('')
        + `</div>`;
    }

    // every tag anywhere in the list, first-casing wins, alphabetical
    function knownTags(list) {
      const seen = new Map();
      for (const p of (list || [])) {
        for (const t of tagsOfRow(p)) {
          const k = String(t).toLowerCase();
          if (!seen.has(k)) seen.set(k, String(t));
        }
      }
      return [...seen.values()].sort((a, b) => a.localeCompare(b));
    }

    // ---- a row's own tags, and the two owner-only editors ----------------
    const tagChipsHtml = p => {
      const tags = tagsOfRow(p);
      if (!tags.length) return '';
      return `<span class="ptags">` + tags.map(t =>
        `<button class="tchip row${D.pages.tag.toLowerCase() === t.toLowerCase() ? ' on' : ''}"
           type="button" data-act="filter-tag" data-tag="${esc(t)}" style="--th:${tagHue(t)}"
           title="Only pages tagged ${esc(t)}">${esc(t)}</button>`).join('') + `</span>`;
    };

    // The rename box carries the name the row is CURRENTLY shown under —
    // emptying it is how a reader takes their own name back off and lets the
    // page call itself whatever it calls itself again.
    const renameHtml = (p, text) => `<div class="pedit rename">
        <input class="pinput" type="text" value="${esc(text)}" aria-label="Name for this page"
          maxlength="200" data-act="rename-input" data-url="${esc(p.url)}">
        <button class="rebtn" data-act="rename-save" data-url="${esc(p.url)}" type="button">save</button>
        <button class="rebtn" data-act="rename-no" type="button">cancel</button>
        <span class="phint">empty = the page’s own name</span>
      </div>`;

    // One box holding the whole list, comma-separated: adding and removing are
    // the same edit, and the menu underneath completes the tag being typed
    // against every tag already in use.
    // The value is seeded with a trailing ", " when the row already has tags,
    // so the token under the caret opens EMPTY — and an empty token is what
    // makes the menu below offer every tag in use (pick-from-existing) instead
    // of only completions of the last tag. saveTags splits on commas and drops
    // empties, so the seed costs nothing on the way back.
    const tagSeed = p => tagsOfRow(p).join(', ') + (tagsOfRow(p).length ? ', ' : '');
    const tagEditHtml = (p, text) => `<div class="pedit tags">
        <input class="pinput" type="text" value="${esc(text)}"
          aria-label="Tags for this page" maxlength="520" autocomplete="off"
          data-act="tag-input" data-url="${esc(p.url)}">
        <button class="rebtn" data-act="tag-save" data-url="${esc(p.url)}" type="button">save</button>
        <button class="rebtn" data-act="tag-no" type="button">cancel</button>
        <div class="tagmenu" hidden></div>
      </div>`;

    function pageRowHtml(p) {
      const n = p.threads | 0;
      const cur = isCurrentUrl(p.url);
      // has_session = the companion holds a botference session for this page,
      // i.e. there are bots in it. A page of pure notes has none, and the
      // difference is worth one muted glyph.
      const chat = p.has_session
        ? `<span class="pchat" title="${esc(CHAT_TIP)}" aria-label="${esc(CHAT_TIP)}">${CHAT_SVG}</span>`
        : '';
      const confirming = D.pages.confirm != null && sameUrl(D.pages.confirm, p.url);
      const err = D.pages.rowErr && sameUrl(D.pages.rowErr.url, p.url)
        ? `<div class="prow-err">${esc(D.pages.rowErr.text)}</div>` : '';
      // Naming a page and filing it are the OWNER's: a guest reading a shared
      // companion never sees either control, and the companion would refuse
      // them anyway.
      const mine = !!D.owner;
      const row = D.pages.row;
      const onRow = rowEditMode(row) !== 'none' && sameUrl(row.url, p.url);
      const editing = onRow && row.kind === 'rename';
      const filing = onRow && row.kind === 'tag';
      const acts = confirming
        ? `<span class="pconfirm">delete page + its chat?
             <button class="rebtn yes" data-act="page-del-yes" data-url="${esc(p.url)}" type="button">yes</button>
             <button class="rebtn" data-act="page-del-no" type="button">no</button></span>`
        : `${mine ? `<button class="rebtn pren" data-act="page-rename" data-url="${esc(p.url)}" type="button"
             title="Rename this page" aria-label="Rename this page">✎</button>
           <button class="rebtn ptag" data-act="page-tag" data-url="${esc(p.url)}" type="button"
             title="Tag this page" aria-label="Tag this page">#</button>` : ''}
           <button class="rebtn pexport" data-act="page-export" data-url="${esc(p.url)}" type="button"
             title="${esc(EXPORT_ROW_TIP())}" aria-label="${esc(EXPORT_ROW_TIP())}">${OBSIDIAN_SVG}</button>
           <button class="rebtn pdel" data-act="page-del" data-url="${esc(p.url)}" type="button"
             title="Delete this page and its chat" aria-label="Delete this page and its chat">✕</button>`;
      const edit = mine && editing ? renameHtml(p, row.text) : (mine && filing ? tagEditHtml(p, row.text) : '');
      return `<div class="prow${cur ? ' current' : ''}" data-url="${esc(p.url)}" data-kind="${esc(kindOfRow(p))}">
        <button class="prow-main" data-act="page-open" data-url="${esc(p.url)}" type="button"
          title="${esc(cur ? 'back to this page’s comments' : p.url)}">
          <span class="ptitle">${esc(p.title || p.url)}</span>
          <span class="pmeta"><span class="psite">${esc(hostOf(p.url))}</span> · <span class="pkind">${esc(KIND_NAME[kindOfRow(p)])}</span> · <span class="pcount">${n} thread${n === 1 ? '' : 's'}</span> · <span class="pwhen">${esc(relTime(p.updated_at))}</span>${cur ? '<span class="pcur"> · this page</span>' : ''}${chat}</span>
        </button>
        ${acts}${tagChipsHtml(p)}${edit}${err}
      </div>`;
    }

    function renderPages() {
      if (!D.mounted || !D.el.pages) return;
      keepTyping(() => paintPages());
    }
    function paintPages() {
      const list = D.pages.list;
      const shown = list ? shownPages() : [];
      const filtered = !!(D.pages.kind || D.pages.tag);
      let body;
      if (!list && isLoading(D.pages)) body = `<div class="empty">loading…</div>`;
      else if (D.pages.err && !(list && list.length)) {
        body = `<div class="empty"><b>Could not load your pages</b>${esc(D.pages.err)}</div>`;
      } else if (!list || !list.length) {
        body = `<div class="empty">nothing annotated yet — highlight some text to start</div>`;
      } else if (!shown.length) {
        // a filter that matches nothing says so as a filter, not as an empty
        // archive — and offers the way out in the same line
        body = `<div class="empty">nothing here under this filter —
          <button class="fclear" data-act="filter-clear" type="button">show everything</button></div>`;
      } else {
        body = shown.map(pageRowHtml).join('');
      }
      const filters = list && list.length
        ? `<div class="pfilter">${kindChips(list)}${tagRail(list)}</div>` : '';
      D.el.pages.innerHTML = `<div class="pages-head">
          <button class="backbtn" data-act="pages-back" type="button" title="Back to this page">← Back</button>
          <span class="pages-title">Library</span>
        </div><div class="libpane"></div>
        <div class="pages-list"><div class="list-head">All annotated pages${
          list && list.length ? ' · ' + (filtered ? `${shown.length} of ${list.length}` : list.length) : ''
        }</div>${filters}${body}</div>`;
      renderLibrary();
    }

    // The inline rename/tag box, just opened: focus in it, caret at the end,
    // and the completion menu drawn from what is in the box. Only on opening —
    // a live refresh of the list keeps the box's focus and caret by itself
    // (keepTyping), and must not pull the focus here from wherever it is.
    function focusRowEditor() {
      const el = D.el.pages && D.el.pages.querySelector('.pedit .pinput');
      if (!el || D.shadow.activeElement === el) return;
      el.focus();
      try { el.setSelectionRange(el.value.length, el.value.length); } catch { /* ignore */ }
      if (el.dataset.act === 'tag-input') paintTagMenu(el);
    }

    // ---- the library ----------------------------------------------------
    // One conversation about everything in the list below it. Rendered from the
    // same four helpers the page chat uses (msgsHtml · outboxHtml · streamsHtml
    // · statusHtml) and the same composer, so markdown, maths, tool rows,
    // the newest-messages window, wait states, optimistic sends and the @-menu all arrive here
    // already working — the only thing that is ours is the copy and the target.
    //
    // It repaints on its own, without the pages list: an answer arriving must
    // not rebuild the rows underneath it (and take their scroll position with
    // them) every time a token lands.
    function renderLibrary() {
      const el = D.el.pages && D.el.pages.querySelector('.libpane');
      if (!el) return;
      // a reply landing in the library repaints only this, so it keeps the
      // box being typed in (and its draft) the way render() does
      keepTyping(() => {
        const T = LIBRARY_TARGET;
        const msgs = (D.library.page && D.library.page.page_chat) || [];
        const body = msgsHtml(T, msgs) + outboxHtml(T) + streamsHtml(T);
        const has = !!(D.library.page && (msgs.length || (D.outbox[T] || []).length));
        const ln = D.library.line;
        const note = ln.text
          ? `<div class="lib-note${ln.tone === 'bad' ? ' err' : ''}">${esc(ln.text)}</div>` : '';
        const acts = has
          ? `<button class="libact" data-act="lib-export" type="button" title="Write this conversation to Obsidian">Export</button>`
            + (D.library.confirm
              ? `<span class="libconfirm">clear it?<button class="libact danger" data-act="lib-clear-yes" type="button">yes</button>`
                + `<button class="libact" data-act="lib-clear-no" type="button">no</button></span>`
              : `<button class="libact" data-act="lib-clear" type="button" title="Forget this conversation and start again">Clear</button>`)
          : '';
        el.innerHTML = `<div class="lib-head">
            <span class="lib-sub">one conversation about everything below</span>${acts}</div>
          <div class="card libchat" data-thread="${T}" style="--author:${MY_COLOR}">
            ${body ? `<div class="thread">${body}</div>`
              : `<div class="empty"><b>Ask about everything you've read</b>The bots read your saved pages, quotes and comments to answer — mention one to begin.</div>`}
            ${note}
            ${statusHtml(T)}
            ${composerHtml(T, 'Ask about everything you’ve read…', '', CHAT_HINT, true)}
          </div>`;
        // The whole shadow root, not just this pane: fillMarkdown empties the
        // slot map as it goes, so filling a subtree would strand every slot the
        // other panes had just minted. Filling everything is idempotent — a slot
        // already filled is simply no longer in the map.
        fillMarkdown(D.shadow);
        decorateRuns(D.shadow);
      });
    }

    // /index is a map keyed by pageKey; the list is ours to order — newest
    // conversation first, which is the only order anybody browses history in.
    function toPageList(index) {
      const out = [];
      for (const k of Object.keys(index || {})) {
        const v = index[k];
        if (v && v.url) out.push(v);
      }
      return out.sort((a, b) => (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0));
    }

    // `quiet` = a live refresh behind an already-populated list: no loading
    // flicker, and a companion that blinks out leaves the last list on screen.
    // Two reads can overlap (a live refresh behind a click): the second does
    // not move the mode, and whichever answer lands while it is 'loading'
    // settles it; every answer that succeeds still refreshes the rows.
    async function loadPages(quiet) {
      const P = D.pages;
      if (canLoadMove(P, 'ask')) loadMove(P, 'ask');
      if (!quiet) { P.err = ''; renderPages(); }
      const r = await cb('onPages')();
      if (r && r.ok !== false) {
        P.list = toPageList(r.index); P.err = '';
        if (canLoadMove(P, 'got')) loadMove(P, 'got');
      } else if (canLoadMove(P, 'lost')) loadMove(P, 'lost', (r && r.error) || 'could not reach the companion');
      else P.err = (r && r.error) || 'could not reach the companion';
      if (D.view === 'pages') renderPages();
    }

    // Full re-render, but never at the cost of what the user is typing or
    // where they are scrolled: drafts are read back into D.drafts first, the
    // box being typed in gets its focus and caret back (keepTyping), and
    // scroll offsets are restored after.
    function render() {
      if (!D.mounted) return;
      if (D.el.pubprog) D.el.pubprog.hidden = !(D.owner && D.pub.view === 'closed' && pubLive(D.pub.run));
      // an edit whose message is no longer here (deleted, another page) ends
      if (editMode(D.edit) === 'open' && !findMsg(D.edit.target, D.edit.ts, D.edit.author)) moveEdit('leave');
      const cTop = D.el.comments.scrollTop, chTop = D.el.chat.scrollTop;
      const pTop = D.el.pages ? D.el.pages.scrollTop : 0;
      keepTyping(() => {
        // the newest checklist on the page, recomputed from the record: derived
        // state, so a revision replaces the card and a vanished list removes it
        D.tasks = taskSource();
        // …and only if the address still resolves to a message with a list in it:
        // two messages can share a timestamp, and the card must show whatever
        // findMsg shows the transcript rather than a second copy of it
        if (D.tasks && !hasTasks((taskMsg() || {}).text)) D.tasks = null;
        renderComments();
        renderChat();
        // the library is a conversation like the others and moves with the same
        // events; the list it sits above is not touched
        if (D.view === 'pages') renderLibrary();
        // …and the bubble, if one is up, BEFORE the markdown is filled: its
        // cards park their text in the same slot map every other message does,
        // and fillMarkdown clears the map when it is done
        renderBubbles();
        scheduleOrderNumbers();
        fillMarkdown(D.shadow);
        fillFigures(D.shadow);
        // …and then the code blocks get their Run buttons and their results,
        // which need the markdown to exist first and the record to say what the
        // last run of each block printed
        decorateRuns(D.shadow);
        // …and the tasks card gets the newest checklist, moved out of a rendering
        // of the message it lives in (same ordinals, same /tick)
        fillTasks();
        lockRestored(D.shadow);
        // the edit box holds the draft exactly (an HTML parser drops a
        // textarea's leading newline, so the markup alone cannot promise it)
        const eb = editBox();
        if (eb && editMode(D.edit) === 'open' && eb.value !== D.edit.text) eb.value = D.edit.text;
      });
      D.el.comments.scrollTop = cTop;
      D.el.chat.scrollTop = chTop;
      if (D.el.pages) D.el.pages.scrollTop = pTop;
      restoreMention();
      paintFoot();
      paintRound();
      // AFTER the scrollTop restore above, which is what it overrides: the
      // held thread outranks "the pane was where it was", because the pane
      // being where it was is exactly what loses the card the reader just
      // wrote in. Nothing else about render() changes — a drawer with no hold
      // behaves precisely as it did.
      holdInView();
      // …and a landing at the foot that is being kept is made again on what
      // was just drawn
      keepFoot();
    }

    function harvestDrafts() {
      if (!D.mounted) return;
      // the edit box's draft is D.edit's, not D.drafts'
      noteEditBox();
      D.shadow.querySelectorAll('.composer').forEach(c => {
        const target = c.getAttribute('data-target');
        const ta = c.querySelector('textarea');
        if (!target || !ta || target === '__edit__') return;
        // a cancelled new comment's box is still on screen until this render
        // rebuilds: its words are not a draft, they are what was cancelled
        if (target === '__new__' && !D.pending) return;
        // No in-flight exception is needed any more: a sent message leaves the
        // composer synchronously (queueSend) and lives in D.outbox until the
        // companion confirms it, so there is nothing here to read back.
        if (ta.value) D.drafts[target] = ta.value; else delete D.drafts[target];
      });
    }

    // ---- the box being typed in survives a rebuild -------------------------
    // THE REPORT: while the bots work and the reader keeps typing, every now
    // and then the cursor leaves the box and the next keystrokes go nowhere.
    // A rebuild (innerHTML) throws the focused box away and draws a new one;
    // its text came back (D.drafts) and the pane's scroll came back, but not
    // the focus, the caret, or the box's own scroll. Streaming only patches
    // the live text, which is why it bit only when a full redraw landed.
    //
    // So every rebuild of a pane runs inside keepTyping: it notes the text box
    // that has the focus (by what it is FOR — the composer's target, the
    // input's role or row — never by node), harvests the drafts, paints, and
    // puts the focus back on the box drawn for the same thing. The note is a
    // value that lives for one rebuild; nothing is remembered between them.
    //
    // It never GIVES focus: no text box in the drawer focused before (nothing,
    // a button, the web page itself) → nothing done after. A box that survived
    // (a bubble is patched, not rebuilt) is left alone, and so is one that is
    // gone or hidden now (thread resolved, tab changed) — nothing else is
    // focused in its place. And it never scrolls: preventScroll, and the pane
    // is put back where it was if the browser moved it to show the caret, so
    // render()'s scroll restore, holdInView and landAtFoot decide as before.
    function typingKey(el) {
      const comp = el.tagName === 'TEXTAREA' && el.closest('.composer[data-target]');
      if (comp) return `.composer[data-target="${cssq(comp.getAttribute('data-target'))}"] textarea`;
      const role = el.getAttribute('data-role');
      if (role) return `[data-role="${cssq(role)}"]`;
      const act = el.getAttribute('data-act'), url = el.getAttribute('data-url');
      if (act && url != null) return `[data-act="${cssq(act)}"][data-url="${cssq(url)}"]`;
      return null;
    }
    function noteTyping() {
      const el = D.mounted ? D.shadow.activeElement : null;
      if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) return null;
      const key = typingKey(el);
      if (!key) return null;
      let start = null, end = null, dir = 'none';
      try { start = el.selectionStart; end = el.selectionEnd; dir = el.selectionDirection || 'none'; } catch (_) { /* no selection on this input type */ }
      // A composer's text is D.drafts, which the caller may have changed on
      // purpose (a send empties it); a one-line box (a row's name, an
      // artifact's brief) has no other copy than the box itself.
      const own = !el.closest('.composer');
      return { el, key, start, end, dir, top: el.scrollTop, value: own ? el.value : null };
    }
    function putTypingBack(n) {
      if (!n || n.el.isConnected || !D.mounted) return;
      if (D.shadow.activeElement) return;          // something else has it now
      const box = [...D.shadow.querySelectorAll(n.key)].find(b => !b.closest('.bubble'));
      if (!box || box.disabled) return;
      const pane = box.closest('.pane');
      if (!pane || pane.hidden) return;            // the reader is not looking at it
      if (n.value != null && box.value !== n.value) box.value = n.value;
      const keep = pane.scrollTop;
      try { box.focus({ preventScroll: true }); } catch (_) { box.focus(); }
      if (D.shadow.activeElement !== box) return;  // the browser would not
      if (n.start != null) {
        const len = box.value.length;
        try { box.setSelectionRange(Math.min(n.start, len), Math.min(n.end, len), n.dir); } catch (_) { /* no selection on this input type */ }
      }
      box.scrollTop = n.top;
      if (pane.scrollTop !== keep) pane.scrollTop = keep;
    }
    function keepTyping(paint) {
      // a character half chosen with an input method: the redraw waits for it
      // (see IME_MODES); one whose box has lost the focus is over already
      if (imeMode(D.ime) !== 'none') {
        if (D.ime.el.isConnected && D.shadow.activeElement === D.ime.el) {
          if (imeMode(D.ime) === 'composing') moveIme('hold');
          return;
        }
        moveIme('end');
      }
      const typing = noteTyping();
      harvestDrafts();
      paint();
      putTypingBack(typing);
    }

    function paintTabs() {
      if (!D.mounted) return;
      if (!CAPS.highlights && D.tab !== 'chat') D.tab = 'chat';
      // a council folder nobody has vouched for yet has exactly one thing to
      // say, and it is on this tab
      if (D.project && !isYes(D.project)) D.tab = 'chat';
      // Memory is the owner's own vault: a guest is not shown a tab that would
      // 403 behind them, and a tab that goes away takes the view with it.
      if (D.el.memtab) {
        D.el.memtab.hidden = !D.owner;
        const n = Number(D.memory.counts && D.memory.counts.due) || 0;
        if (D.el.mCount) { D.el.mCount.textContent = n > 99 ? '99+' : String(n); D.el.mCount.hidden = !n; }
      }
      if (D.tab === 'memory' && !D.owner) D.tab = CAPS.highlights ? 'comments' : 'chat';
      D.el.tabs.querySelectorAll('.tab').forEach(b => b.classList.toggle('on', b.dataset.tab === D.tab));
      paintView();
    }

    // One switch decides what the body is: the tabbed thread views, or the
    // pages library on top of both (tab bar included — there is nothing to
    // switch between while you are browsing other pages).
    function paintView() {
      if (!D.mounted) return;
      const pages = D.view === 'pages';
      D.el.tabs.hidden = pages;
      D.el.pages.hidden = !pages;
      D.el.comments.hidden = pages || D.tab !== 'comments';
      D.el.chat.hidden = pages || D.tab !== 'chat';
      if (D.el.memory) D.el.memory.hidden = pages || D.tab !== 'memory';
      const btn = D.shadow.querySelector('[data-act="pages"]');
      if (btn) {
        btn.classList.toggle('on', pages);
        btn.setAttribute('aria-pressed', pages ? 'true' : 'false');
      }
    }

    function paintConn() {
      if (!D.mounted) return;
      D.el.conn.classList.toggle('off', D.conn === 'offline' || D.conn === 'reload' || D.conn === 'signin');
      D.el.conn.classList.toggle('pending', D.conn === 'connecting');
      // the same words everywhere (config.js CONN_WORDS); offline is a button
      D.el.conn.querySelector('.ctext').textContent =
        CFG.CONN_WORDS[D.conn] + (D.conn === 'offline' ? ' — retry' : '');
    }

    // ---- the review round strip -----------------------------------------
    //
    // Send review fans a round out into one turn per open comment, and each of
    // those turns re-renders its own card. That is right for the card and
    // useless for the round: twenty comments in, the reader has no count, no
    // position, and no way to tell "still working" from "finished and quiet".
    // The footbar cannot say it either — it reports the TURN in flight, which
    // is one twentieth of the thing they started.
    //
    // So this is a second, persistent line that belongs to the ROUND. Its
    // state is the companion's (it built the queue and sees every turn
    // boundary) and arrives as a broadcast, which is what makes it survive a
    // refresh, a reopened drawer, and a second tab watching the same page.
    //
    // Naming the comment is the point of it — "answering comment 4 of 12" with
    // nothing else is a progress bar, and a progress bar is not what a reader
    // wants here. The quote makes it a place, and clicking it goes there.
    const roundQuote = q => {
      const s = String(q || '').replace(/\s+/g, ' ').trim();
      return s.length > 90 ? s.slice(0, 89) + '…' : s;
    };
    function paintRound() {
      if (!D.mounted || !D.el.round) return;
      const r = D.round;
      if (!r) { D.el.round.hidden = true; D.el.round.innerHTML = ''; return; }
      const total = Number(r.total) || 0;
      const done = Number(r.answered) || 0;
      if (!r.running) {
        // the outcome, and a way to put it away: a note that cannot be
        // dismissed is a note that eventually gets ignored
        D.el.round.className = 'roundbar done';
        D.el.round.innerHTML = `<span class="rtick">✓</span>`
          + `<span class="rtext">round done — ${done} of ${total} answered</span>`
          + `<button class="rdismiss" data-act="round-dismiss" type="button" aria-label="dismiss">✕</button>`;
        D.el.round.hidden = false;
        return;
      }
      const at = Math.min(done + 1, total);
      const quote = roundQuote(r.current_quote);
      // Between turns there is nothing in flight and saying "answering
      // comment N" would be a small lie, so it says what is true instead.
      const body = r.current
        ? `<span class="rtext">answering comment ${at} of ${total}</span>`
          + (quote ? `<button class="rjump" data-act="round-jump" data-target="${esc(r.current)}" type="button" title="scroll to this comment">“${esc(quote)}”</button>` : '')
        : `<span class="rtext">${done ? `${done} of ${total} answered` : `review round — ${total} comments`} · waiting for the next turn</span>`;
      D.el.round.className = 'roundbar';
      D.el.round.innerHTML = `<span class="spin">◐</span>${body}`
        + `<span class="rcount">${done}/${total}</span>`;
      D.el.round.hidden = false;
    }

    function paintFoot() {
      if (!D.mounted) return;
      const busy = turnsIn('working', 'stopping');
      const lost = turnsIn('lost');
      const anyRunning = busy.length > 0 || lost.length > 0;
      let html = '';
      if (busy.length) {
        html = chipBody(busy) + (turnsIn('working').length
          ? `<button class="stop" data-act="interrupt" type="button">✕ stop</button>`
          : '<span class="stopping">stopping…</span>');
        D.el.foot.setAttribute('aria-label', workingLabel(busy));
      } else if (lost.length) {
        html = esc(TURN_LOST_TEXT);
      } else if (D.footNote.text) {
        html = esc(D.footNote.text);
      } else if (D.bridge) {
        html = esc('bridge: ' + D.bridge);
      } else {
        html = esc(HINT);
      }
      if (!busy.length) D.el.foot.removeAttribute('aria-label');
      D.el.foot.innerHTML = html;
      D.el.foot.classList.toggle('err', D.footNote.mode === 'error' && !anyRunning);
    }

    // ---- the footbar's message -----------------------------------------------
    // ONE list of what the footbar is saying (FOOT_NOTES), ONE field
    // (D.footNote), ONE function that changes it (footNoteMove), which refuses
    // a move its table does not allow. The moves:
    //   say     put up a message of some mode; allowed from every mode, since a
    //           new message always replaces the old one
    //   clear   back to no message; allowed from every mode
    //   expire  a timed message running out; allowed only from the timed modes
    //           (info goes after 6 s, saved after 12 s, warning after 15 s),
    //           and only for the very message the timer was set for: a busy
    //           line or an error is never timed out, and a timer left over from
    //           an earlier message does nothing.
    // setFootNote(mode, text) is the short way to say or clear.
    const FOOT_NOTES = Object.freeze(['idle', 'busy', 'info', 'saved', 'warning', 'error']);
    const FOOT_NOTE_LIFE = Object.freeze({ info: 6000, saved: 12000, warning: 15000 });
    const FOOT_NOTE_MOVES = Object.freeze({
      say: FOOT_NOTES,
      clear: FOOT_NOTES,
      expire: Object.freeze(Object.keys(FOOT_NOTE_LIFE)),
    });
    function footNoteMove(move, { mode, text, seq } = {}) {
      const from = FOOT_NOTE_MOVES[move];
      if (!from || from.indexOf(D.footNote.mode) === -1) return false;
      if (move === 'say' && (FOOT_NOTES.indexOf(mode) === -1 || mode === 'idle')) return false;
      if (move === 'expire' && seq !== D.footNote.seq) return false;
      const next = D.footNote.seq + 1;
      D.footNote = move === 'say' ? { mode, text: String(text || ''), seq: next } : { mode: 'idle', text: '', seq: next };
      const life = move === 'say' ? FOOT_NOTE_LIFE[mode] : 0;
      if (life) setTimeout(() => footNoteMove('expire', { seq: next }), life);
      paintFoot();
      return true;
    }
    function setFootNote(mode, text) {
      return mode === 'idle' ? footNoteMove('clear') : footNoteMove('say', { mode, text });
    }
    D.footNoteMove = footNoteMove;                           // test/blygdrawer.test.mjs

    // ---- agents popover --------------------------------------------------
    // Deliberately behind a gear: a model picker, two context gauges and a
    // relay button in the header would be clutter on controls almost nobody
    // touches twice a day. It is the council's agents panel boiled down to
    // what fits in a popover. Built with DOM nodes because everything in it —
    // option lists, gauge numbers, companion error text — is data reported by
    // the bridge, and none of it should ever become markup.

    // The companion's empty state is {current:null, options:null, status:null,
    // bridge:"stopped"}: nothing is broken, the bridge simply has not been
    // started — it starts on the first @mention. "disabled" is the one state
    // the user cannot fix from here (companion launched --no-agents).
    const SLEEP_TEXT = {
      asleep: 'agents are asleep — they wake on the first @mention',
      off: 'agents are off on this companion',
    };
    function popMode() {
      const m = D.models;
      if (m.bridge === 'disabled') return 'off';
      // a companion that never answered is not the same as a sleeping bridge:
      // say nothing about the agents, the error line already speaks
      if (m.line.tone === 'bad' && !m.options) return 'unknown';
      if (m.bridge === 'stopped' || !m.options) return 'asleep';
      return 'live';
    }

    // 86000 → "86k", 1500 → "1.5k", 640 → "640"
    function compactK(n) {
      if (n == null || !isFinite(n)) return '';
      const a = Math.abs(n);
      if (a < 1000) return String(Math.round(n));
      const v = n / 1000;
      return (a < 10000 ? Math.round(v * 10) / 10 : Math.round(v)) + 'k';
    }
    // "2h ago" — the age of a page in the archive list, in prose, for a reader
    // who is reading rather than scanning. `shortAge` above is the chip
    // vocabulary; see the note there for why they are two.
    function relTime(ts) {
      const t = Date.parse(ts);
      if (!isFinite(t)) return '';
      const s = Math.max(0, Math.round((Date.now() - t) / 1000));
      if (s < 45) return 'just now';
      const min = Math.round(s / 60);
      if (min < 60) return min + 'm ago';
      const h = Math.round(min / 60);
      if (h < 24) return h + 'h ago';
      return Math.round(h / 24) + 'd ago';
    }

    // Two pickers per agent, built from the same rule: model and effort. Both
    // arrive as {current, options} and both go null the moment the bridge is
    // not running, which is what disables them.
    const modelCur = a => (D.models.current && D.models.current[a]) || '';
    const modelList = a => (D.models.options && D.models.options[a]) || null;
    const effortCur = a => (D.models.effort && D.models.effort.current && D.models.effort.current[a]) || '';
    const effortList = a => (D.models.effort && D.models.effort.options && D.models.effort.options[a]) || null;
    // Which auth an agent will run on. Unlike model and effort this is the
    // COMPANION's setting, not the bridge's, so it never goes null and never
    // greys out with a sleeping agent — the same reasoning as verbosity below.
    //
    // The companion stores THREE modes: 'auto' (a saved key is used, else the
    // subscription — Claude Code's own rule), 'subscription' and 'key'. The
    // drawer shows TWO, because 'auto' is not a thing a reader can be billed
    // for: it is whichever of the other two the saved keys resolve it to, and
    // that resolution is the only answer worth putting on screen. Moving the
    // switch stores the explicit mode; nothing here ever writes 'auto' back.
    const keyStatus = a => (D.models.keys && D.models.keys[a]) || 'unset';
    const authCur = a => (D.models.keys && D.models.keys.modes && D.models.keys.modes[a]) || 'auto';
    const BILL_POS = ['subscription', 'key'];
    const BILL_LABEL = { subscription: 'subscription', key: 'API key' };
    function effAuth(agent) {
      const mode = authCur(agent);
      return mode === 'auto' ? (keyStatus(agent) === 'set' ? 'key' : 'subscription') : mode;
    }
    // one entry per kind of picker, so a third kind costs a row here and
    // nothing anywhere else
    const PICKERS = {
      model: { cur: modelCur, list: modelList, attr: 'data-agent', row: '.pop-modelrow' },
      effort: { cur: effortCur, list: effortList, attr: 'data-effort', row: '.pop-effort' },
    };
    const pickerCur = (agent, kind) => PICKERS[kind].cur(agent);
    const pickerList = (agent, kind) => PICKERS[kind].list(agent);

    // '—' is not a level: it is "the bridge has not said". The companion
    // reports effort.current.codex as null until it has been set even once,
    // and preselecting `low` there would be the drawer inventing an answer.
    const NOPICK = '—';
    function optionsFor(cur, list) {
      if (!list || !list.length) return [cur || NOPICK];
      if (!cur) return [NOPICK].concat(list);
      // a value the bridge no longer offers is still what is running: show it
      return list.indexOf(cur) === -1 ? [cur].concat(list) : list.slice();
    }
    const optionList = agent => optionsFor(modelCur(agent), modelList(agent));

    function buildSelect(agent, kind) {
      const sel = mk('select');
      sel.setAttribute(PICKERS[kind].attr, agent);
      const cur = pickerCur(agent, kind);
      const list = pickerList(agent, kind);
      for (const o of optionsFor(cur, list)) {
        const opt = mk('option');
        opt.value = o;
        opt.textContent = o;
        if (o === cur) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.disabled = !(list && list.length);
      return sel;
    }
    function relayButton(agent, label, title, act = 'relay') {
      const b = mk('button', (agent === 'both' ? 'relay both' : 'relay') + (act === 'fresh' ? ' fresh' : ''));
      b.type = 'button';
      b.setAttribute('data-act', act);
      b.setAttribute('data-agent', agent);
      b.title = title;
      b.textContent = label;
      return b;
    }

    const RELAY_TIP = 'hand off to a fresh session (context reset)';
    const FRESH_TIP = 'restart with NO memory of this chat — for a bot that has gone wrong; say the context again';
    const VERB_TIP = 'how the bots talk: short = 2-3 crisp sentences; long = at most 4-5';
    const VERB_LEVELS = ['short', 'long'];
    const TYPE_TIP = 'how a live answer arrives: typed = revealed as it is written; '
      + 'instant = shown the moment it lands (and always, if your system asks for less motion)';
    const TYPE_MODES = ['type', 'instant'];
    const TYPE_LABEL = { type: 'typed', instant: 'instant' };
    const BUB_TIP = 'where a comment is read when you click its highlight, and written '
      + 'when you start one on a selection: panel = the drawer, as always; '
      + 'bubbles = a small card beside the passage, with the panel left shut';
    const BUB_MODES = ['panel', 'bubbles'];

    // The popover's switch idiom, in one place: two positions, a middle dot,
    // one of them on. Two states are a switch and not a menu — and the reply
    // length and each agent's billing are both exactly two states, so they had
    // better look like the same kind of control rather than two inventions.
    //   o = {cls, seg, act, attr, positions:[{value,label}], label, title, attrs}
    function segSwitch(o) {
      const seg = mk('span', o.cls);
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', o.label);
      if (o.title) seg.title = o.title;
      o.positions.forEach((p, i) => {
        if (i) {
          const sep = mk('span', 'vsep');
          sep.setAttribute('aria-hidden', 'true');
          sep.textContent = '·';
          seg.appendChild(sep);
        }
        const b = mk('button', o.seg);
        b.type = 'button';
        b.setAttribute('data-act', o.act);
        b.setAttribute(o.attr, p.value);
        for (const k in (o.attrs || {})) b.setAttribute(k, o.attrs[k]);
        if (o.title) b.title = o.title;
        b.textContent = p.label;
        seg.appendChild(b);
      });
      return seg;
    }

    // Which auth this agent bills, as a switch the reader can act on. The
    // labels are the two answers; there is no third position for 'auto',
    // because "whatever the keys resolve to" is not something anyone chooses.
    const BILL_TIP = 'what this agent bills: your CLI login, or the API key saved in the extension’s settings';
    function billSwitch(agent) {
      return segSwitch({
        cls: 'pop-bill', seg: 'bseg', act: 'bill', attr: 'data-bill',
        label: agent + ' billing', title: BILL_TIP,
        attrs: { 'data-agent': agent },
        positions: BILL_POS.map(v => ({ value: v, label: BILL_LABEL[v] })),
      });
    }

    // The one preference in here that is not about an agent: how long an answer
    // in a 420px column is allowed to be. Two states, so it is a switch and not
    // a menu — segmented, 12px, and it says what each end means on hover.
    function verbosityRow() {
      const row = mk('div', 'pop-verbrow');
      const label = mk('span', 'pop-verblabel');
      label.textContent = 'replies';
      row.appendChild(label);
      row.appendChild(segSwitch({
        cls: 'pop-verb', seg: 'vseg', act: 'verb', attr: 'data-level',
        label: 'reply length', title: VERB_TIP,
        positions: VERB_LEVELS.map(v => ({ value: v, label: v })),
      }));
      return row;
    }

    // Who answers first when a message goes to both bots (@all). The
    // companion's own setting, like reply length: 'alternate' (the default)
    // takes turns, one @all message after another, in each conversation.
    const FIRST_TIP = 'when both bots answer: alternate = they take turns going first; or always Claude, or always Codex';
    const FIRST_OPTS = [['alternate', 'alternate'], ['claude', 'Claude'], ['codex', 'Codex']];
    function firstRow() {
      const row = mk('div', 'pop-verbrow pop-firstrow');
      const label = mk('span', 'pop-verblabel');
      label.textContent = 'first to reply';
      row.appendChild(label);
      row.appendChild(segSwitch({
        cls: 'pop-verb pop-first', seg: 'fseg', act: 'first', attr: 'data-first',
        label: 'who answers first', title: FIRST_TIP,
        positions: FIRST_OPTS.map(([value, label]) => ({ value, label })),
      }));
      return row;
    }

    // The other preference in here that is not about an agent: whether a live
    // answer is typed out or dropped in. Unlike reply length this one is the
    // DRAWER's, not the companion's — nothing on the wire changes — so it is
    // always there, even with the agents asleep.
    function typingRow() {
      const row = mk('div', 'pop-verbrow pop-typerow');
      const label = mk('span', 'pop-verblabel');
      label.textContent = 'typing';
      row.appendChild(label);
      row.appendChild(segSwitch({
        cls: 'pop-verb pop-type', seg: 'tseg', act: 'typing', attr: 'data-typing',
        label: 'how answers arrive', title: TYPE_TIP,
        positions: TYPE_MODES.map(v => ({ value: v, label: TYPE_LABEL[v] })),
      }));
      return row;
    }

    // …and the one under it, which is the same kind of preference about the
    // same kind of thing: not how an answer ARRIVES but where a comment is
    // READ. Two positions again, so it is a switch and not a menu, and the
    // drawer's own — nothing on the wire changes either way.
    function bubblesRow() {
      const row = mk('div', 'pop-verbrow pop-bubrow');
      const label = mk('span', 'pop-verblabel');
      label.textContent = 'comments';
      row.appendChild(label);
      row.appendChild(segSwitch({
        cls: 'pop-verb pop-bub', seg: 'bubseg', act: 'bubbles', attr: 'data-bubbles',
        label: 'where a comment is read', title: BUB_TIP,
        positions: BUB_MODES.map(v => ({ value: v, label: v })),
      }));
      return row;
    }

    // A quiet way to the only place a key is ever typed. The drawer renders
    // inside whatever page you are reading — its DOM is that page's DOM — so
    // the extension's own options page takes the key and this is a link to it,
    // never a field.
    function keysRow() {
      const row = mk('div', 'pop-keysrow');
      const b = mk('button', 'pop-keyslink');
      b.type = 'button';
      b.setAttribute('data-act', 'keys');
      b.title = 'add or remove the keys these switches bill to — opens the extension’s settings, '
        + 'the only place a key is ever typed';
      b.textContent = 'API keys…';
      row.appendChild(b);
      return row;
    }

    function paintModels() {
      const pop = D.el.pop;
      if (!pop) return;
      pop.textContent = '';
      const head = mk('div', 'pop-head');
      head.textContent = 'Agents';
      pop.appendChild(head);

      for (const agent of AGENT_ORDER) {
        const group = mk('div', 'pop-agentrow');
        group.setAttribute('data-agent', agent);
        group.style.setProperty('--author', authorColor(agent));

        // one grid for the whole agent: [name | picker | relay], two rows deep.
        // The <label>s inside it are display:contents (drawer.css), so clicking
        // a name still focuses its select while both selects share a column.
        const line = mk('div', 'pop-line');
        const row = mk('label', 'pop-row pop-modelrow');
        const name = mk('span', 'pop-agent');
        const mark = mk('span', 'pop-mark');
        mark.innerHTML = MARKS[agent] || '';       // authored SVG, never data
        name.appendChild(mark);
        name.appendChild(document.createTextNode(agent));
        row.appendChild(name);
        row.appendChild(buildSelect(agent, 'model'));
        line.appendChild(row);
        // outside the <label>: a click on a label is forwarded to its control,
        // which would drop the select open every time you asked for a relay
        line.appendChild(relayButton(agent, 'relay', agent + ' — ' + RELAY_TIP));
        line.appendChild(relayButton(agent, 'fresh', agent + ' — ' + FRESH_TIP, 'fresh'));

        // how hard that model thinks, on the row under the model it belongs to
        const eff = mk('label', 'pop-row pop-effort');
        const effName = mk('span', 'pop-sub');
        effName.textContent = 'effort';
        eff.appendChild(effName);
        eff.appendChild(buildSelect(agent, 'effort'));
        line.appendChild(eff);

        // and what it bills: the subscription it is logged into, or a key.
        // A <div> and not a <label> like the rows above it — a label forwards
        // its clicks to one control, and this one has two.
        const auth = mk('div', 'pop-row pop-auth');
        auth.hidden = true;                    // until the companion reports keys
        const authName = mk('span', 'pop-sub');
        authName.textContent = 'billing';
        auth.appendChild(authName);
        auth.appendChild(billSwitch(agent));
        line.appendChild(auth);

        // and which account it is signed in as: one row per bot, a choice when
        // this machine has more than one (the companion's /accounts, owner only)
        const acct = mk('label', 'pop-row pop-account');
        acct.hidden = true;                    // until the companion lists accounts
        const acctName = mk('span', 'pop-sub');
        acctName.textContent = 'account';
        acct.appendChild(acctName);
        const acctSel = mk('select');
        acctSel.setAttribute('data-account', agent);
        acct.appendChild(acctSel);
        line.appendChild(acct);
        group.appendChild(line);

        const g = mk('div', 'gauge');
        g.hidden = true;
        const bar = mk('span', 'gauge-bar');
        bar.appendChild(mk('span', 'gauge-fill'));
        const tick = mk('span', 'gauge-tick');
        tick.title = 'auto-relay at 50%';
        bar.appendChild(tick);
        g.appendChild(bar);
        g.appendChild(mk('span', 'gauge-label'));
        group.appendChild(g);

        const reset = mk('div', 'pop-reset');
        reset.hidden = true;
        group.appendChild(reset);
        pop.appendChild(group);
      }

      const sleep = mk('div', 'pop-sleep');
      sleep.hidden = true;
      pop.appendChild(sleep);

      const foot = mk('div', 'pop-foot');
      foot.appendChild(mk('span', 'pop-auto'));
      foot.appendChild(relayButton('both', 'relay both', 'both agents — ' + RELAY_TIP));
      pop.appendChild(foot);
      pop.appendChild(verbosityRow());
      pop.appendChild(firstRow());
      pop.appendChild(typingRow());
      pop.appendChild(bubblesRow());
      pop.appendChild(keysRow());

      pop.appendChild(mk('div', 'pop-hint'));
      syncModels();
    }

    // Everything the companion can change under an open popover is repainted
    // in place — no rebuild, so a `models` broadcast never yanks the select the
    // user is mid-way through using.
    function syncModels() {
      const pop = D.el.pop;
      if (!pop || !pop.querySelector('.pop-agentrow')) return;
      const m = D.models;
      const mode = popMode();
      const st = m.status || {};

      for (const agent of AGENT_ORDER) {
        const group = pop.querySelector('.pop-agentrow[data-agent="' + agent + '"]');
        if (!group) continue;
        group.classList.toggle('asleep', mode !== 'live');

        syncPicker(group, agent, 'model');
        syncPicker(group, agent, 'effort');
        syncAuth(group, agent);
        syncAccount(group, agent);
        paintGauge(group, agent, st[agent]);
      }
      syncVerbosity();
      syncFirst();
      syncTyping();
      syncBubbles();

      const sleep = pop.querySelector('.pop-sleep');
      sleep.textContent = SLEEP_TEXT[mode] || '';
      sleep.hidden = !SLEEP_TEXT[mode];

      const auto = pop.querySelector('.pop-auto');
      const ar = m.status ? m.status.auto_relay : null;
      auto.textContent = ar == null ? '' : (ar ? 'auto-relay at 50%' : 'auto-relay off');

      // one bridge, one queue: while any relay is in flight every relay button
      // waits, including the one in the footer
      pop.querySelectorAll('button.relay').forEach(b => { b.disabled = D.relaying || mode === 'off'; });
      paintModelHint();
    }

    // One picker, repainted in place. The option list is rebuilt only when it
    // actually differs — replacing a <select> the user has open would close it
    // under their finger every time a `models` broadcast arrived.
    function syncPicker(group, agent, kind) {
      const row = group.querySelector(PICKERS[kind].row);
      const sel = group.querySelector('select[' + PICKERS[kind].attr + ']');
      if (!row || !sel) return;
      const cur = pickerCur(agent, kind);
      const list = pickerList(agent, kind);
      const want = optionsFor(cur, list);
      const have = [].map.call(sel.options, o => o.value);
      if (have.join('\u0000') !== want.join('\u0000')) {
        row.replaceChild(buildSelect(agent, kind), sel);
      } else {
        if (cur && sel.value !== cur) sel.value = cur;
        sel.disabled = !(list && list.length);
      }
    }

    // Verbosity is the companion's own preference, not the bridge's, so it
    // survives a sleeping agent — but a companion too old to report one has
    // nothing to switch, and the row simply is not there.
    function syncVerbosity() {
      const row = D.el.pop && D.el.pop.querySelector('.pop-verbrow');
      if (!row) return;
      const v = D.models.verbosity || '';
      row.hidden = !v;
      row.querySelectorAll('.vseg').forEach(b => {
        const on = b.getAttribute('data-level') === v;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    // …and who goes first, the same way: a companion too old to report it has
    // no row
    function syncFirst() {
      const row = D.el.pop && D.el.pop.querySelector('.pop-firstrow');
      if (!row) return;
      const v = D.models.first_reply || '';
      row.hidden = !v;
      row.querySelectorAll('.fseg').forEach(b => {
        const on = b.getAttribute('data-first') === v;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    // …and the drawer's own. Always shown (no companion is involved), but the
    // switch reads 'instant' and is disabled when the system has asked for
    // reduced motion: the setting is still whatever the reader chose, and
    // what is HAPPENING is instant, which is what the control should say.
    function syncTyping() {
      const row = D.el.pop && D.el.pop.querySelector('.pop-typerow');
      if (!row) return;
      const forced = reducedMotion();
      const v = forced ? 'instant' : D.typeMode;
      row.classList.toggle('forced', forced);
      row.querySelectorAll('.tseg').forEach(b => {
        const on = b.getAttribute('data-typing') === v;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
        b.disabled = forced;
        b.title = forced ? 'your system asks for reduced motion — answers arrive instantly' : TYPE_TIP;
      });
    }

    // …and the switch under it. No reduced-motion clause here: where a comment
    // is read is not a question about animation (what the FAN does about
    // reduced motion is the bubble's own business, in placeBubble).
    function syncBubbles() {
      const row = D.el.pop && D.el.pop.querySelector('.pop-bubrow');
      if (!row) return;
      row.querySelectorAll('.bubseg').forEach(b => {
        const on = b.getAttribute('data-bubbles') === D.bubbles;
        b.classList.toggle('on', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }

    // pct is whatever the companion reported and is never recomputed from
    // tokens/window — a pushed event's token count may be newer than its pct.
    function paintGauge(group, agent, s) {
      const g = group.querySelector('.gauge');
      const reset = group.querySelector('.pop-reset');
      const pct = s && s.pct != null && isFinite(s.pct)
        ? Math.max(0, Math.min(100, Math.round(s.pct))) : null;
      if (pct == null) {
        g.hidden = true;
      } else {
        const tk = compactK(s.tokens), win = compactK(s.window);
        g.querySelector('.gauge-fill').style.width = pct + '%';
        g.querySelector('.gauge-label').textContent =
          tk && win ? pct + '% · ' + tk + ' / ' + win : pct + '%';
        g.title = agent + (s.model ? ' · ' + s.model : '') + ' · ' + pct + '% of the context window used';
        g.hidden = false;
      }
      const rel = s && s.last_relay_at ? relTime(s.last_relay_at) : '';
      reset.textContent = rel ? 'memory reset ' + rel : '';
      reset.title = rel && s.last_relay_tier ? 'last relay: ' + s.last_relay_tier : '';
      reset.hidden = !rel;
    }

    function paintModelHint() {
      const el = D.el.pop && D.el.pop.querySelector('.pop-hint');
      if (!el) return;
      const m = D.models;
      el.classList.toggle('err', m.line.tone === 'bad');
      // when the agents are asleep the sleep line has already said so; a second
      // line of small print under it would only repeat itself
      const text = isLoading(m) ? 'loading…'
        : m.line.text ? m.line.text
        : popMode() === 'live' ? 'takes effect on the next turn'
        : '';
      el.textContent = text;
      el.hidden = !text;
    }

    async function openModels() {
      if (!D.mounted) return;
      setPopover('models');
      D.el.pop.hidden = false;
      if (canLoadMove(D.models, 'ask')) loadMove(D.models, 'ask');
      setLine(D.models, '');
      paintModels();
      if (typeof document !== 'undefined') document.addEventListener('mousedown', onDocDown, true);
      let r;
      try { r = await cb('onModels')(); } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      // the mode only; the line under the pickers (note, and err for its
      // colour) is what every pick writes too, so it is set below as before
      const settled = r && r.ok !== false ? 'got' : 'lost';
      if (canLoadMove(D.models, settled)) loadMove(D.models, settled, '', null);
      refreshAccounts();
      if (r && r.ok !== false) {
        ingestModels(r);
        // the companion answered: a failure the line still shows no longer stands
        if (D.models.line.tone === 'bad') setLine(D.models, '');
      } else {
        D.models.options = null;
        D.models.status = null;
        D.models.effort = null;
        setLine(D.models, (r && r.error) || 'could not reach the companion', 'bad');
      }
      if (popIs('models')) paintModels();
    }

    // The companion's whole answer about the agents (GET /models), into the
    // remembered copy every model picker, the @-menu and the route pills read.
    function ingestModels(r) {
      D.models.current = r.current || {};
      D.models.options = r.options || null;
      // a companion that never heard of `status` simply has no gauges
      D.models.status = r.status || null;
      // …and one that never heard of effort/verbosity gets no pickers and no
      // reply-length switch, rather than empty ones
      D.models.effort = r.effort || null;
      D.models.verbosity = r.verbosity || '';
      D.models.first_reply = r.first_reply || '';
      D.models.bridge = r.bridge || '';
      if (Array.isArray(r.commands) && r.commands.length) {
        D.commands = r.commands;
        if (popIs('help')) paintHelp();
      }
      // …and one too old to have keys at all leaves the billing row out
      ingestKeys(r.keys);
    }
    // The same GET, without the "loading…" line: the remembered list is
    // otherwise only refreshed by a `models` broadcast (a bot turn, a switch),
    // so a model that became available since would be missing until the next
    // message. Asked when the panel opens (and when a billing switch waits on
    // a key). A failure leaves what is remembered alone. An open model menu
    // is repainted in place, never rebuilt (syncModels).
    async function refreshModels() {
      let r;
      try { r = await cb('onModels')(); }
      catch { return; }
      if (!r || r.ok === false) return;
      ingestModels(r);
      if (popIs('models')) syncModels();
    }

    // ---- the /help popup ---------------------------------------------------
    // What can be typed in a box here, one line each, from the command table
    // (live on the `models` event, else the fallback). Every composer — page
    // chat, a comment thread, the library — takes the same few commands: a
    // /lasso typed in a thread still attaches to the page's chat, which is
    // where the bots read it from.
    function paintHelp() {
      const pop = D.el.helppop;
      if (!pop) return;
      pop.innerHTML = `<div class="help-head"><span class="pop-head">Commands</span>
        <button class="help-x" type="button" data-act="help-close" aria-label="Close" title="Close (Esc)">×</button></div>` +
        helpGroups(D.commands).map(g => `<div class="help-group">${g.name ? `<div class="help-gname">${esc(g.name)}</div>` : ''}` +
          g.rows.map(r => `<div class="help-row"><code>${esc(r.cmd)}${r.args ? ` <span class="help-args">${esc(r.args)}</span>` : ''}</code>` +
            `<span class="help-hint">${esc(r.hint)}</span></div>`).join('') + `</div>`).join('') +
        `<div class="help-foot">Type / or @ in any box for suggestions</div>`;
    }
    function openHelp(target) {
      if (!D.mounted || !D.el.helppop) return;
      setPopover('help');
      D.helpFrom = target || '';
      closeMention();
      paintHelp();
      D.el.helppop.hidden = false;
      const x = D.el.helppop.querySelector('.help-x');
      if (x) x.focus();
    }
    // Esc events a layer has already answered (see api.escape)
    const escUsed = new WeakSet();
    // ---- which pop-over is open (POPOVERS) ----------------------------------
    // THE ONE SETTER. Any pop-over may replace any other, so the only move it
    // refuses is to a name that is not on the list. Leaving one takes its
    // panel down (POP_HIDE), which is how opening the next closes the last.
    const popIs = name => D.popover === name;
    function setPopover(next) {
      if (POPOVERS.indexOf(next) === -1) throw new Error('pop-over: no such one ' + next);
      const prev = POPOVERS.indexOf(D.popover) === -1 ? 'none' : D.popover;
      if (prev === next) return false;
      D.popover = next;
      if (POP_HIDE[prev]) POP_HIDE[prev](next);
      return true;
    }
    const POP_HIDE = {
      // the composer /help was asked from gets the focus back — when /help
      // closes, not when another pop-over takes its place
      help: next => {
        if (D.el.helppop) D.el.helppop.hidden = true;
        const box = next === 'none' && D.helpFrom && composerBox(D.helpFrom);
        D.helpFrom = '';
        if (box) box.focus();
      },
      models: () => {
        if (D.el.pop) D.el.pop.hidden = true;
        if (typeof document !== 'undefined') document.removeEventListener('mousedown', onDocDown, true);
      },
      export: () => {
        if (D.mounted && D.el.exportpick) { D.el.exportpick.hidden = true; D.el.exportpick.innerHTML = ''; }
        if (typeof document !== 'undefined') document.removeEventListener('mousedown', onExportDown, true);
      },
      reader: () => {
        if (D.mounted && D.el.readerpick) { D.el.readerpick.hidden = true; D.el.readerpick.innerHTML = ''; }
      },
      projects: () => {
        if (D.mounted && D.el.projpick) { D.el.projpick.hidden = true; D.el.projpick.innerHTML = ''; }
        if (typeof document !== 'undefined') document.removeEventListener('mousedown', onProjDown, true);
      },
    };
    // closing is "none", and only for the one that is open
    function closeHelp() { if (popIs('help')) setPopover('none'); }
    function closeModels() { if (popIs('models')) setPopover('none'); }
    // page-side clicks: everything inside the shadow root retargets to the host,
    // so this only ever fires for clicks on the page itself
    const onDocDown = e => { if (!D.host || !D.host.contains(e.target)) closeModels(); };

    async function pickModel(agent, model) {
      setLine(D.models, 'switching ' + agent + '…', 'plain');
      paintModelHint();
      const r = await cb('onSetModel')(agent, model);
      if (r && r.ok === false) {
        setLine(D.models, r.error || 'could not switch model', 'bad');
      } else {
        D.models.current = Object.assign({}, D.models.current, { [agent]: model });
        setLine(D.models, agent + ' → ' + model + whenApplied(r), 'plain');
      }
      paintModelHint();
    }

    // Model and effort are stored preferences now, so they can be set with the
    // agents asleep. Saying only "claude → opus" there would read as a switch
    // that had happened; this is the half-sentence that keeps it honest.
    const whenApplied = r => (r && r.applies === 'at-wake' ? ' — applies when the agents wake' : '');

    // Effort rides the same road as the model switch: queued as a control turn,
    // reported inline, and never a dialog. The companion's refusal text (an
    // agent that has no effort levels, a bridge that died between the GET and
    // the POST) is the message.
    async function pickEffort(agent, level) {
      setLine(D.models, agent + ' effort → ' + level + '…', 'plain');
      paintModelHint();
      let r;
      try { r = await cb('onSetEffort')(agent, level); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        setLine(D.models, (r && r.error) || 'could not change effort', 'bad');
      } else {
        const eff = D.models.effort || (D.models.effort = { current: {}, options: null });
        eff.current = Object.assign({}, eff.current, { [agent]: level });
        setLine(D.models, agent + ' effort → ' + level + whenApplied(r), 'plain');
      }
      syncModels();
    }

    // The switch was moved. A companion setting, not a bridge one, so it
    // applies without a control turn — the companion restarts an idle bridge
    // itself and says so when a running turn means the change has to wait.
    //
    // "API key" with no key saved is not a setting that could work, so it is
    // not sent: the switch is held mid-flight and the options page — the only
    // place a key is ever typed — is opened at that agent's field. What settles
    // it is the companion's own answer about the keys, never this click.
    async function doBill(agent, pos) {
      if (!agent || BILL_POS.indexOf(pos) === -1) return;
      if (pos === 'key' && keyStatus(agent) !== 'set') {
        D.models.keyPending = agent;
        setLine(D.models, 'no ' + agent + ' key saved — opening settings…', 'plain');
        syncModels();
        cb('onOpenOptions')(agent);
        return;
      }
      if (effAuth(agent) === pos && !D.models.keyPending) return;
      D.models.keyPending = null;
      const k = D.models.keys || (D.models.keys = {});
      const prev = (k.modes && k.modes[agent]) || 'auto';
      // optimistic, like every other switch in here: it has to move under the
      // finger, and it goes back if the companion says no
      k.modes = Object.assign({}, k.modes, { [agent]: pos });
      setLine(D.models, agent + ' billing → ' + BILL_LABEL[pos] + '…', 'plain');
      syncModels();
      let r;
      try { r = await cb('onSetKeyMode')(agent, pos); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        k.modes = Object.assign({}, k.modes, { [agent]: prev });
        setLine(D.models, (r && r.error) || 'could not change billing', 'bad');
      } else {
        setLine(D.models, agent + ' billing → ' + BILL_LABEL[pos]
          + (r.applies === 'next-restart' ? ' (from the next turn)' : ''), 'plain');
      }
      syncModels();
    }

    // Everything the companion says about keys arrives here, and nowhere else
    // writes D.models.keys except the optimistic half of doBill. A pending
    // switch is settled by this and only by this: either the key turned up (and
    // `auto` now resolves to it, so the switch lands on "API key" by itself) or
    // it did not, and the switch goes back where it was. No key, no key mode.
    function ingestKeys(k) {
      if (k === undefined) return;     // a companion too old to mention them
      D.models.keys = k || null;
      const pending = D.models.keyPending;
      if (!pending) return;
      D.models.keyPending = null;
      if (!(k && k[pending] === 'set')) {
        setLine(D.models, 'no ' + pending + ' key saved — ' + pending + ' stays on the subscription', 'plain');
      }
    }

    // A switch with two positions and a third thing that is not a position:
    // "asked for a key, waiting to hear whether there is one".
    // The account row: the bot's signed-in email, and a choice of the other
    // accounts this machine has for it. Rebuilt only when the list changed,
    // so an open <select> is never replaced under the finger.
    const accountLabel = x => (x.email || x.label || x.id) + (x.signed_in ? '' : ' (not signed in)');
    function syncAccount(group, agent) {
      const row = group.querySelector('.pop-account');
      const sel = group.querySelector('select[data-account]');
      if (!row || !sel) return;
      const list = D.models.accounts && D.models.accounts[agent];
      row.hidden = !(list && list.length);
      if (row.hidden) return;
      const key = JSON.stringify(list.map(x => [x.id, accountLabel(x)]));
      if (sel.getAttribute('data-key') !== key) {
        sel.textContent = '';
        for (const x of list) {
          const o = mk('option');
          o.value = x.id;
          o.textContent = accountLabel(x);
          sel.appendChild(o);
        }
        sel.setAttribute('data-key', key);
      }
      const cur = list.find(x => x.current) || list[0];
      if (cur) sel.value = cur.id;
      sel.disabled = list.length < 2 || D.models.accountPending === agent;
      row.title = list.length < 2
        ? 'the only ' + agent + ' account on this machine — add another with: botference profile account add ' + agent + ' <label>'
        : 'which ' + agent + ' account the bot signs in with; applies from its next turn';
    }
    async function refreshAccounts() {
      let r;
      try { r = await cb('onAccounts')(); } catch { r = null; }
      // an old companion, or a guest: no row at all rather than an empty one
      D.models.accounts = r && r.ok !== false ? r.accounts : null;
      if (popIs('models')) syncModels();
    }
    async function pickAccount(agent, id) {
      const list = (D.models.accounts && D.models.accounts[agent]) || [];
      const want = list.find(x => x.id === id);
      if (!want || want.current) return;
      D.models.accountPending = agent;
      setLine(D.models, agent + ' account → ' + accountLabel(want) + '…', 'plain');
      syncModels();
      let r;
      try { r = await cb('onSetAccount')(agent, id); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.models.accountPending = null;
      if (!r || r.ok === false) {
        setLine(D.models, (r && r.error) || 'could not change account', 'bad');
      } else {
        if (r.accounts) D.models.accounts = Object.assign({}, D.models.accounts, { [agent]: r.accounts });
        setLine(D.models, agent + ' account → ' + accountLabel(want)
          + (r.applies === 'next-restart' ? ' (from the next turn)' : ''), 'plain');
      }
      syncModels();
    }

    function syncAuth(group, agent) {
      const seg = group.querySelector('.pop-bill');
      const row = group.querySelector('.pop-auth');
      if (!seg || !row) return;
      // a companion too old to report its key status has nothing to switch
      row.hidden = !(D.models.keys && D.models.keys.modes);
      if (row.hidden) return;
      const pending = D.models.keyPending === agent;
      const cur = pending ? '' : effAuth(agent);
      // the companion still says "key" but there is no key left to bill: the
      // CLIs would quietly fall back, so the row says so instead
      const missing = !pending && authCur(agent) === 'key' && keyStatus(agent) !== 'set';
      // codex is the honest exception: its stored ChatGPT login beats a key in
      // the environment, so a key there is a fallback, not an override
      const codexCaveat = agent === 'codex' && cur === 'key' && keyStatus(agent) === 'set'
        ? 'codex uses a key only when it is not logged in with ChatGPT'
        : '';
      const tip = missing
        ? 'no ' + agent + ' key saved — add one in the extension’s settings, or this stays on the subscription'
        : codexCaveat || BILL_TIP;
      seg.title = tip;
      seg.querySelectorAll('.bseg').forEach(b => {
        const pos = b.getAttribute('data-bill');
        const on = pos === cur;
        const mid = pending && pos === 'key';
        b.classList.toggle('on', on);
        b.classList.toggle('pending', mid);
        b.setAttribute('aria-pressed', mid ? 'mixed' : on ? 'true' : 'false');
        b.title = tip;
      });
      row.classList.toggle('warn', !!missing);
    }

    // How long the answers are. Optimistic — the switch has to move under the
    // finger — and put back if the companion says no.
    async function setVerbosity(level) {
      if (!level || D.models.verbosity === level) return;
      const prev = D.models.verbosity;
      D.models.verbosity = level;
      setLine(D.models, 'replies: ' + level, 'plain');
      syncModels();
      let r;
      try { r = await cb('onSetVerbosity')(level); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        D.models.verbosity = prev;
        setLine(D.models, (r && r.error) || 'could not change how the bots talk', 'bad');
      }
      syncModels();
    }

    // Who answers first. Optimistic like reply length, put back on a refusal.
    async function setFirstReply(first) {
      if (!first || D.models.first_reply === first) return;
      const prev = D.models.first_reply;
      D.models.first_reply = first;
      setLine(D.models, first === 'alternate' ? 'first to reply: they take turns' : 'first to reply: ' + (first === 'claude' ? 'Claude' : 'Codex'), 'plain');
      syncModels();
      let r;
      try { r = await cb('onSetFirstReply')(first); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        D.models.first_reply = prev;
        setLine(D.models, (r && r.error) || 'could not change who answers first', 'bad');
      }
      syncModels();
    }

    // Relay = hand the agent a fresh session carrying a summary of this one.
    // The companion refuses it when there is nothing to relay ("agents are
    // idle"); that refusal is normal traffic, so it lands inline in the
    // popover, not in a thrown error.
    async function doRelay(agent, kind = 'relay') {
      if (D.relaying) return;
      D.relaying = true;
      const verb = kind === 'fresh' ? 'restarting' : 'relaying';
      setLine(D.models, agent === 'both' ? verb + ' both…' : verb + ' ' + agent + '…', 'plain');
      syncModels();                       // disables every relay button first
      let r;
      try { r = await cb(kind === 'fresh' ? 'onFresh' : 'onRelay')(agent); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.relaying = false;
      if (!r || r.ok === false) {
        setLine(D.models, (r && r.error) || 'could not reach the companion', 'bad');
      } else {
        setLine(D.models, agent === 'both' ? 'both agents relayed' : agent + ' relayed', 'plain');
      }
      syncModels();
    }

    // ---- events ---------------------------------------------------------
    // ---- WHAT EVERY BUTTON IN THE DRAWER DOES ---------------------------
    //
    // One entry per `data-act`, and this list is the drawer's whole action
    // vocabulary. It was a linear `if (act === 'x')` chain a hundred arms long
    // — every arm one to three statements and a return, which is a dispatch
    // table written the long way, and which meant a new action went in wherever
    // there was room rather than where it belonged.
    //
    // The table is exactly the chain it replaces: every key was distinct and
    // every arm returned, so order among them never meant anything. The arms
    // that were NOT simple dispatch stay hand-written under the lookup in the
    // click handler, and say there why.
    //
    // A row is called with `(btn, target, e)` — the button, its `data-target`
    // (resolved once by the caller, since most rows want it), and the click.
    // Rows take only as many of the three as they use, so a row's signature
    // says what it reads.
    const ACTS = {
      'close': () => close(),
      'models': () => { if (popIs('models')) closeModels(); else openModels(); },
      'help-close': () => closeHelp(),
      'relay': (btn) => { if (!btn.disabled) doRelay(btn.dataset.agent); },
      'mic': (btn, target) => micTap(target),
      'note-x': (btn, target) => note(target, ''),
      'dict-swap': (btn, target) => dictSwap(target),
      'fresh': (btn) => { if (!btn.disabled) doRelay(btn.dataset.agent, 'fresh'); },
      'verb': (btn) => setVerbosity(btn.dataset.level),
      'first': (btn) => setFirstReply(btn.dataset.first),
      'typing': (btn) => setTyping(btn.dataset.typing),
      'bubbles': (btn) => setBubbles(btn.dataset.bubbles),
      // ---- the bubble's own controls --------------------------------------
      // Every one of them names its THREAD, because there can be a dozen
      // bubbles up and "the bubble" is not a thing: the stack fanned or
      // squashed, the ✕ (which closes that one and leaves the rest), the pip
      // that takes the reader to the foot of a thread they had scrolled up in,
      // and the quiet way into the panel — which is exactly the road a
      // highlight click takes when the panel is the reader's setting.
      'bubble-fan': (btn, target) => fanBubble(target),
      'bubble-close': (btn, target) => hideBubble(target),
      'bubble-pip': (btn, target) => bubbleToFoot(target),
      'bubble-panel': (btn, target) => {
        const id = target || frontBubble();
        // a comment not yet sent moves to the panel's own new-comment card,
        // draft and all — the same card a selection opens there
        if (id === NEW_ID) { newToPanel(); return; }
        hideAllBubbles();
        open('comments');
        focus(id);
        scrollToThread(id);
      },
      'bill': (btn) => doBill(btn.dataset.agent, btn.dataset.bill),
      'keys': () => cb('onOpenOptions')(null),
      // "use the page's own commenting" / "let Discuss comment here":
      // content.js persists the answer per page, swaps which selection pill
      // is live, and hands the new state back through setReviewHost
      'page-comments': (btn) => cb('onPageComments')(btn.dataset.want === '1'),
      'doc-notes-add': btn => { if (docNotes) docNotes.setAdd(!!btn.checked); },
      'doc-notes-rename': () => {
        if (!docNotes) return;
        docNotes.startRename();
        const i = D.shadow.querySelector('.dntitle');
        if (i) { i.focus(); try { i.setSelectionRange(i.value.length, i.value.length); } catch (_) { /* not text */ } }
      },
      'doc-notes-rename-go': () => { if (docNotes) docNotes.rename(); },
      'doc-notes-rename-no': () => { if (docNotes) docNotes.cancelRename(); },
      'pdf-import': () => doPdfImport(),
      'pdf-import-no': () => { PDF.dismissed = true; PDF.err = ''; render(); },
      'pdf-saved-ok': () => { PDF.out = null; render(); },
      'export': () => { if (popIs('export')) closeExportPick(); else openExportPick(); },
      'filein': () => { if (popIs('projects')) closeProjPick(); else openProjPick(); },
      'proj-file': (btn) => fileInProject(btn.dataset.root, btn.dataset.pid, !btn.dataset.on),
      // the bot's suggestion, answered. Yes files it; no puts the chip away
      // for this tab and is not remembered anywhere else — the reader may
      // change their mind on the next reply.
      'file-yes': (btn) => fileInProject(btn.dataset.root, btn.dataset.pid, true),
      'file-no': (btn) => {
        const row = btn.closest && btn.closest('[data-ts]');
        if (row && row.dataset.ts) D.projects.declined.push(row.dataset.ts);
        render();
      },
      // ---- lasso ---------------------------------------------------------
      // Attaching is the only thing here that changes anything, and it is
      // always one click by the reader — never a bot, never automatic.
      'lasso-attach': (btn) => doAttach(btn.dataset.kind, btn.dataset.id),
      'lasso-all': (btn) => {
        const box = btn.closest && btn.closest('.lassofind');
        const rows = box ? [...box.querySelectorAll('[data-act="lasso-attach"]')] : [];
        doAttachAll(rows.map(b => ({ kind: b.dataset.kind, id: b.dataset.id })));
      },
      'lasso-dismiss': (btn) => {
        // a bot's offer is dismissed for THIS reply only (and only in this
        // tab); the composer's own find row is simply thrown away
        const bot = btn.closest && btn.closest('.frombot');
        const row = bot && bot.closest && bot.closest('[data-ts]');
        if (row && row.dataset.ts) D.lasso.declined.push(String(row.dataset.ts));
        else D.lasso = { ...D.lasso, target: '', query: '', results: [], head: '', err: '', done: '' };
        lassoPaint();
      },
      'lasso-x': (btn) => doDetach(btn.dataset.path),
      // the mark, changed after the fact — both ways, one click each
      'set-mark': (btn, target) => doSetMark(target, btn.dataset.mark),
      // the bot's strike suggestion, answered. Yes mints a strikeout of the
      // reader's own on the same passage and leaves this thread alone; no puts
      // the chip away for this tab and is remembered nowhere else.
      'strike-yes': (btn, target) => {
        doStrikeFrom(target, btn.dataset.ts, Number(btn.dataset.idx) || 0,
          btn.dataset.why, btn.dataset.passage || '',
          Number(btn.dataset.page) || 0);
      },
      'strike-no': (btn) => {
        // ONE CHIP, not the reply: a bot may make three suggestions in one
        // answer and turning down the first says nothing about the other two.
        const chip = btn.closest && btn.closest('.strikechip');
        const y = chip && chip.querySelector('[data-act="strike-yes"]');
        if (y) D.strikes.declined.push(String(y.dataset.ts) + '#' + (Number(y.dataset.idx) || 0));
        render();
      },
      // …and going to look at it, which IS a deliberate arrival: the hold on
      // the discussion ends here, because the reader has asked to be somewhere
      // else (focusThread's own release rule does it).
      'strike-view': (btn, target) => { focus(target); scrollToThread(target); },
      // ---- the question vault ------------------------------------------
      // The reader's button, and the bot's offer answered. Both end in the
      // same one call, because there is exactly one way a card is made and
      // the reader's part in it is over the moment they click.
      'make-q': (btn, target) => doMakeQuestion(target),
      'q-yes': (btn, target) => doMakeQuestion(target, { from_msg: btn.dataset.ts, hint: btn.dataset.why }),
      // …and the third thing a confirm can be: not another card, but a
      // rewrite of one this discussion already filed.
      'q-revise': (btn, target) => doReviseQuestion(target, btn.dataset.ts),
      'q-no': (btn) => {
        const row = btn.closest && btn.closest('[data-ts]');
        if (row && row.dataset.ts) D.questions.declined.push(row.dataset.ts);
        render();
      },
      'q-note-x': () => { D.questions.note = null; render(); },
      'quiz': () => cb('onOpenQuiz')(),
      'following': () => cb('onOpenFollowing')(),
      'reader-ext': () => chooseReader('external'),
      // ---- the Memorize tab -------------------------------------------
      'mem-scope': (btn) => { D.memory.scope = btn.dataset.scope || 'page'; loadMemory(); },
      'mem-answer': (btn) => answerMemory(Number(btn.dataset.choice)),
      'mem-next': () => nextMemory(),
      'mem-flag': (btn, target) => retireMemory(target, 'flag'),
      'mem-drop': (btn, target) => retireMemory(target, 'drop'),
      'mem-page': (btn) => bg({ t: 'open-here', path: `/p/${btn.dataset.key || ''}` }),
      // the duplicate hint's three answers: drop the other one, drop this
      // one, or say they are different (which pins the pair so the hint
      // never comes back)
      'mem-dup-drop': (btn, target) => retireMemory(target, 'drop'),
      'mem-dup-keep': (btn, target) => keepMemoryPair(target, btn.dataset.other),
      // a thread's own "filed as a memory · view": the tab, opened on the
      // page this thread is on, which is where its questions are
      'mem-open': (btn, target) => {
        holdOff();
        D.tab = 'memory';
        D.memory.scope = 'page';
        // start the sitting on THIS thread's own question, where it is due
        D.memory.focus = target || '';
        paintTabs();
        rememberTab();
        loadMemory();
      },
      'export-run': (btn) => pickExport(btn.dataset.mode),
      // ---- Publish as blyg (every one of these runs only on a trusted click: the delegated handler above) ----
      'order-toggle': () => setOrderMode(orderOn() ? 'off' : 'on'),
      'order-created': () => creationThreadOrder(),
      'order-up': (btn, target) => moveThreadOrder(target, -1),
      'order-down': (btn, target) => moveThreadOrder(target, 1),
      'pub-open': (btn, target) => pubOpen(target),
      'pub-open-upto': (btn, target) => pubOpen(target, btn.dataset.ts),
      'pub-scope': (btn, t, e) => pubStart(btn.dataset.scope, e, btn.dataset.join || ''),
      'pub-prompts': (btn) => { if (D.pub.view === 'choosing') pubPrompts(btn.checked ? 'shown' : 'locked'); },
      // a post changed outside the plugin: keep it (nothing is written) or replace it (the start again, with outside: 'replace')
      'pub-outside-keep': () => { if (D.pub.view === 'choosing' && D.pub.outside !== 'none') pubClose(); },
      'pub-outside-replace': (btn, t, e) => { if (D.pub.view === 'choosing' && D.pub.outside !== 'none') { pubOutside('replacing'); pubStart(D.pub.scope || 'one', e); } },
      // the note is the one source of truth: its words replace this comment's (nothing is published)
      'pub-outside-adopt': (btn, t, e) => { if (D.pub.view === 'choosing' && D.pub.outside === 'asking') { pubOutside('adopting'); pubStart(D.pub.scope || 'one', e); } },
      'pub-confirm': (btn, t, e) => pubAct('confirm', e),
      'pub-cancel': () => pubAct('cancel'),
      'pub-retry': (btn, t, e) => pubAct('retry', e),
      'pub-continue': (btn, t, e) => pubAct('continue', e),
      'pub-stop-continue': (btn, t, e) => pubAct('continue', e, 'stop'),
      'pub-abandon': () => pubAct('abandon'),
      'pub-stop-abandon': () => pubAct('abandon', null, 'stop'),
      'pub-forget': () => pubAct('forget'),
      'pub-pic-refresh': () => { if (D.pub.view === 'confirming') { pubPic('waiting', { tries: 0 }); paintPub(); pubPicAsk(true); } },
      'pub-review': () => pubReview(),
      'pub-progress': () => pubProgress(),
      'pub-close': () => pubClose(),
      'pub-queue-cancel': btn => pubQueueCancel(btn.dataset.entry),
      'pub-queue-resume': () => pubQueueResume(),
      'export-response': () => toggleResponse(),
      'gap': (btn) => gapAction(btn),
      'gap-save': (btn) => gapSave(btn),
      'gap-cancel': () => setGapEdit(null),
      'pages': () => { holdOff(); if (D.view === 'pages') showThreads(); else showPages(); },
      'pages-back': () => showThreads(),
      'lib-export': () => doLibraryExport(),
      'lib-clear': () => { D.library.confirm = true; setLine(D.library, ''); renderLibrary(); },
      'lib-clear-no': () => { D.library.confirm = false; renderLibrary(); },
      'lib-clear-yes': () => doLibraryClear(),
      'page-open': (btn) => openPageRow(btn.dataset.url),
      'page-export': (btn) => doExportPage(btn.dataset.url),
      'comment-pill': (btn) => { if (setCommentPill(btn.dataset.pill || '', 'choose')) render(); },
      'filter-kind': (btn) => setKindFilter(btn.dataset.kind || ''),
      'filter-tag': (btn) => toggleTagFilter(btn.dataset.tag || ''),
      'filter-clear': () => setFilter('', ''),
      'page-rename': (btn) => openRowEditor('rename', btn.dataset.url),
      'page-tag': (btn) => openRowEditor('tag', btn.dataset.url),
      'rename-save': (btn) => saveRename(btn.dataset.url),
      'tag-save': (btn) => saveTags(btn.dataset.url),
      'tag-pick': (btn) => completeTag(btn.dataset.tag),
      'page-del': (btn) => { D.pages.confirm = btn.dataset.url; D.pages.rowErr = null; renderPages(); },
      'page-del-no': () => { D.pages.confirm = null; renderPages(); },
      'page-del-yes': (btn) => doDeletePage(btn.dataset.url),
      // the round strip: its quote is a place on the page, so it behaves
      // like the quote on a card — scroll there and focus it. Unlike a
      // card's quote there is no orphan/pending guard, because the thread
      // named here is one a bot is answering right now.
      'round-jump': (btn, target) => {
        focus(target);
        cb('onJump')(target);
      },
      'round-dismiss': () => { D.round = null; paintRound(); },
      'jump': (btn, target) => {
        const card = btn.closest('.card');
        if (card && !card.classList.contains('orphaned') && !card.classList.contains('pending')) {
          focus(target); cb('onJump')(target);
        }
      },
      'route': (btn, target) => pickRoute(target, btn.dataset.route),
      'send': (btn, target) => doSend(target),
      'send-retry': (btn, target) => retrySend(target, btn.dataset.out),
      'send-discard': (btn, target) => discardSend(target, btn.dataset.out),
      'cancel-new': () => cancelNew(),
      'tools': (btn) => { const k = btn.dataset.key; D.toolsOpen[k] = !D.toolsOpen[k]; render(); },
      // both ways: a reader who opened the long half
      // of one answer is reading it, not committing to it
      'more': (btn) => { const k = btn.dataset.key; D.moreOpen[k] = !D.moreOpen[k]; render(); },
      // A long code block's fold. Toggled in place rather than through
      // render(): re-rendering would rebuild every markdown slot on the page to
      // show three more lines of python, and a Run in flight sits in the very
      // box being replaced. The key is remembered all the same, so the choice
      // survives the next real render — which is the point of remembering it.
      'code-fold': (btn) => {
        const k = btn.dataset.key;
        const wrap = btn.closest('.codefold');
        const open = !(wrap && wrap.classList.contains('open'));
        if (k) D.codeOpen[k] = open;
        if (wrap) setCodeFold(wrap, open);
      },
      'run': (btn) => doRun(btn),
      'run-stop': (btn) => doRunStop(btn),
      // the tasks card: its fold is a reading position (session only, like
      // every other one here), and ↑ source is the way back to the message
      // the line at the top of a window (a chat's or a thread's): the next
      // stretch of older messages, the one being read kept where it is on screen
      'earlier': (btn, target) => { revealEarlier(target); },
      'tasks-fold': () => { D.tasksOpen = !D.tasksOpen; render(); },
      'ptasks-fold': () => { D.ptasksOpen = !D.ptasksOpen; render(); },
      'tasks-jump': () => jumpToTasks(),
      'interrupt': (btn) => doInterrupt(btn),
      'retry': () => reconnect(),
      'signin': () => cb('onSignin')(),
      'warn-dismiss': () => setWarning(''),
      'copy': (btn) => doCopy(btn),
      'edit': (btn) => startEdit(btn),
      'edit-save': () => { saveEdit(); },
      'edit-cancel': () => cancelEdit(),
      'del-msg': (btn, target) => doDelete(target, btn.dataset.ts),
      'resolve': (btn, target) => doResolve(target, true),
      'reopen': (btn, target) => doResolve(target, false),
      'not-done': (btn, target) => doNotDone(target),
      'resolved-toggle': () => { D.resolvedOpen = !D.resolvedOpen; render(); },
      'ready-toggle': () => { D.readyOpen = !D.readyOpen; render(); },
      'resolved-card': (btn, target) => { D.resolvedCards[target] = !D.resolvedCards[target]; render(); },
      'summarize': (btn, target) => doSummarize(target),
      'root-yes': () => answerRoot(true),
      'root-no': () => answerRoot(false),
      'blogroot-yes': () => answerBlogRoot(true),
      'blogroot-no': () => answerBlogRoot(false),
      'arch-list': () => {
        D.picking = !D.picking;
        if (D.picking && !D.archive.list && !isLoading(D.archive)) { loadArchive(); return; }
        render();
      },
      // one step, inline, like del-thread: the count is the whole of the
      // warning, because "send" here spends real agent time on a message
      // nobody typed
      'send-review': () => { if (canActMove(D.review, 'ask')) actMove(D.review, 'ask'); render(); },
      'review-no': () => { if (canActMove(D.review, 'decline')) actMove(D.review, 'decline'); render(); },
      'review-yes': () => sendReview(),
      // …and its twin, which asks two more things before it spends the turn:
      // what the page should BE, and (filed in more than one project) which
      // project it goes in.
      'make-artifact': () => {
        const filed = filedProjects();
        if (!filed.length) return;
        if (!canActMove(D.artifact, 'ask')) return;
        actMove(D.artifact, 'ask');
        if (!D.artifact.id) { D.artifact.root = filed[0].root; D.artifact.id = filed[0].id; }
        render();
        const box = D.shadow.querySelector('.mkbrief');
        if (box) box.focus();
      },
      'make-artifact-no': () => { if (canActMove(D.artifact, 'decline')) actMove(D.artifact, 'decline'); render(); },
      'make-artifact-yes': () => makeArtifact(),
      // the one act here that makes something public, and it asks first —
      // naming the address, because that is the fact the reader is agreeing to
      'publish': () => {
        if (!publishTarget()) return;
        if (canActMove(D.publish, 'ask')) actMove(D.publish, 'ask');
        render();
      },
      'publish-no': () => { if (canActMove(D.publish, 'decline')) actMove(D.publish, 'decline'); render(); },
      'publish-yes': () => doPublish(),
      // the bot's NEW-project offer, answered. Yes creates the project and
      // files the page in it; no is the same non-event "No" is on every other
      // chip — this tab, this reply, remembered nowhere.
      'proj-new': (btn) => {
        const sel = btn.closest && btn.closest('.filechip')
          && btn.closest('.filechip').querySelector('[data-role="new-root"]');
        createProject(btn.dataset.title, (sel && sel.value) || btn.dataset.root || '',
          btn.dataset.why || '');
      },
      // …and the same act reached by hand, from the bottom of the picker: a
      // reader who does not want to wait to be offered one.
      'proj-new-open': () => { D.projects.newOpen = true; paintProjPick(); },
      'network-output': btn => linkNetworkOutput(btn),
      'network-map': () => cb('onNetworkView')(),
      'proj-new-go': () => {
        const box = D.el.projpick && D.el.projpick.querySelector('[data-role="new-title"]');
        const sel = D.el.projpick && D.el.projpick.querySelector('[data-role="new-root"]');
        createProject((box && box.value) || '', (sel && sel.value) || '', '');
      },
      'arch-new': () => openSession(null),
      // "+ new chat" on every OTHER page: one inline step, because the reader's
      // real question is whether their comments are about to go with it
      'page-chat-new': () => {
        if (D.newchat.mode !== 'idle' && D.newchat.mode !== 'list') return;
        moveNewChat('ask'); render();
      },
      'continue-council': () => continueInCouncil(),
      'page-chat-new-no': () => { if (D.newchat.mode === 'confirm') moveNewChat('decline'); render(); },
      'page-chat-new-yes': () => startPageChat(),
      'page-chat-arch': () => {
        const m = D.newchat.mode;
        if (m === 'reading' || m === 'list') { moveNewChat('hide'); render(); return; }
        if (m !== 'idle' && m !== 'confirm') return;
        moveNewChat('show');
        if (D.newchat.mode === 'reading') { loadPageArchive(); return; }
        render();
      },
      'page-chat-open': (btn) => openPageChat(Number(btn.dataset.index)),
      'del-thread': (btn, target) => { D.confirm = target; render(); },
      'del-thread-no': () => { D.confirm = null; render(); },
      'del-thread-yes': (btn, target) => { D.confirm = null; doDelete(target, null); },
    };

    function wireEvents() {
      // One listener on the pill, whichever of its tools is in it: the mousedown
      // guard has to cover the whole thing (a mousedown anywhere in the pill
      // would otherwise collapse the very selection the click is about), and
      // the click reports WHICH tool by the button's own `data-mark`.
      D.el.selpill.addEventListener('mousedown', e => e.preventDefault());
      D.el.selpill.addEventListener('click', e => {
        if (!isTrustedEvent(e)) return;
        const b = e.target && e.target.closest && e.target.closest('.selbtn');
        if (!b) return;
        e.preventDefault();
        cb('onSelect')(b.getAttribute('data-mark') || 'highlight');
      });

      // …and the chooser that opens where two markings overlap. Same mousedown
      // guard for the same reason, and Esc / arrow keys because its rows are a
      // menu: the reader may have arrived here from the keyboard.
      D.el.markpick.addEventListener('mousedown', e => e.preventDefault());
      D.el.markpick.addEventListener('click', e => {
        if (!isTrustedEvent(e)) return;
        const r = e.target && e.target.closest && e.target.closest('.pickrow');
        if (!r) return;
        e.preventDefault();
        choosePick(r.getAttribute('data-thread') || '');
      });
      D.el.markpick.addEventListener('keydown', e => {
        if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
        const rows = [...D.el.markpick.querySelectorAll('.pickrow')];
        if (!rows.length) return;
        e.preventDefault();
        const at = rows.indexOf(D.shadow.activeElement);
        const step = e.key === 'ArrowDown' ? 1 : -1;
        rows[(at + step + rows.length) % rows.length].focus();
      });

      // resize handle
      D.el.grip.addEventListener('mousedown', beginDrag);
      D.el.grip.addEventListener('dblclick', e => { if (!isTrustedEvent(e)) return; e.preventDefault(); applyWidth(W_DEFAULT); rememberWidth(); });
      window.addEventListener('resize', onWinResize);
      // the page going away (or into the back/forward cache) takes its narrowing with it; coming back puts it again
      window.addEventListener('pagehide', () => pushPage(false));
      window.addEventListener('pageshow', e => { if (e && e.persisted && D.opened) pushPage(true, false); });

      // popover: any in-drawer click outside it dismisses it (the gear's own
      // click is the toggle and must not be eaten here)
      // …and the /help popup the same way: a click anywhere else closes it
      // tapping a mic must not take the focus out of its box: the Send row
      // folds away when the composer loses focus (drawer.css), and the caret
      // is where the dictated words go
      D.shadow.addEventListener('mousedown', e => {
        if (e.target && e.target.closest && e.target.closest('button.mic')) e.preventDefault();
      }, true);
      D.shadow.addEventListener('mousedown', e => {
        if (!popIs('help') || !e.target.closest) return;
        if (e.target.closest('.popover.helppop')) return;
        closeHelp();
      }, true);
      D.shadow.addEventListener('mousedown', e => {
        if (!popIs('models') || !e.target.closest) return;
        if (e.target.closest('.popover') || e.target.closest('[data-act="models"]')) return;
        closeModels();
      }, true);
      D.el.pop.addEventListener('change', e => {
        if (!isTrustedEvent(e)) return;
        const sel = e.target;
        if (!sel || sel.tagName !== 'SELECT' || sel.disabled) return;
        if (sel.value === NOPICK) return;      // the placeholder is not a choice
        // two selects per agent, told apart by which attribute carries the name
        // (billing is a switch, not a select — it goes through the click path)
        const acc = sel.getAttribute('data-account');
        if (acc) { pickAccount(acc, sel.value); return; }
        const eff = sel.getAttribute('data-effort');
        if (eff) { pickEffort(eff, sel.value); return; }
        pickModel(sel.getAttribute('data-agent'), sel.value);
      });

      // Coming back from the options page is the moment a key may have been
      // saved, and nothing about saving one produces an event of its own. So a
      // billing switch left waiting asks again the moment this window is
      // focused — the answer that settles it is always the companion's.
      if (typeof window !== 'undefined') {
        window.addEventListener('focus', () => {
          if (popIs('models') && D.models.keyPending) refreshModels();
        });
      }

      // a checkbox in a bot's checklist. `change` and not `click`, so keyboard
      // toggles count too — and the box has already moved by the time we get
      // here, which is exactly the optimistic state we want to keep or undo.
      D.shadow.addEventListener('toggle', e => {
        const d = e.target;
        if (!d || !d.classList || !d.classList.contains('gapwho') && !d.classList.contains('gapwhy')) return;
        const k = d.getAttribute('data-gap-key');
        if (!k) return;
        if (d.open) D.gapWhy.add(k); else D.gapWhy.delete(k);
      }, true);
      D.shadow.addEventListener('change', e => {
        if (!isTrustedEvent(e)) return;
        const box = e.target;
        if (!box || !box.classList || !box.classList.contains('md-tick')) return;
        doTick(box);
      });

      D.shadow.addEventListener('dragstart', e => {
        if (!isTrustedEvent(e) || !orderOn() || orderRequest !== 'idle') return;
        const h = e.target.closest && e.target.closest('[data-order-drag]');
        if (!h) return;
        orderDrag = h.dataset.orderDrag; e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', orderDrag);
      });
      D.shadow.addEventListener('dragover', e => {
        if (orderDrag && e.target.closest && e.target.closest('.card[data-thread]')) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }
      });
      D.shadow.addEventListener('drop', e => {
        if (!isTrustedEvent(e) || !orderDrag) return;
        e.preventDefault();
        const card = e.target.closest && e.target.closest('.card[data-thread]'), id = orderDrag; orderDrag = '';
        if (!card || card.dataset.thread === id) return;
        const ids = orderThreads().map(t => t.id).filter(x => x !== id), at = ids.indexOf(card.dataset.thread);
        if (at < 0) return;
        const r = card.getBoundingClientRect();
        ids.splice(at + (e.clientY > r.top + r.height / 2 ? 1 : 0), 0, id); saveThreadOrder(ids);
      });
      D.shadow.addEventListener('dragend', () => { orderDrag = ''; });

      D.shadow.addEventListener('click', e => {
        // a click a page made up is not the person's (isTrusted is the browser's word and a script's dispatchEvent cannot say it): none
        // of the drawer's actions is taken on one. The root is closed besides, so a page cannot reach a button to click.
        if (!isTrustedEvent(e)) return;
        // TOUCHING A BUBBLE BRINGS IT FORWARD, whatever was touched and
        // whatever it does — a dozen cards over an article have to be
        // reachable, and the one you just pointed at is the one you mean.
        // (pointerdown raises too, for a drag; this covers a keyboard-driven
        // click and anything that never became a drag.)
        const inBub = e.target && e.target.closest && e.target.closest('.bubble');
        if (inBub) raiseBubble(inBub.getAttribute('data-thread'));
        // a figure from a code-block run: the thumbnail is a link to the size
        // the plot was actually drawn at
        const fig = e.target.closest && e.target.closest('img.runfig, img.filefig-img');
        if (fig && fig.getAttribute('src')) { openLight(fig.getAttribute('src'), fig.alt); return; }
        if (D.el.light && !D.el.light.hidden && e.target.closest &&
            e.target.closest('.lightbox')) { closeLight(); return; }
        const btn = e.target.closest && e.target.closest('[data-act]');
        // any click that is not the @-menu (a row of it included, once it has
        // been handled below) dismisses it — clicking away is a decision too
        if (D.mention && !(btn && btn.dataset.act === 'mention')) {
          const inBox = e.target.closest && e.target.closest('.composer textarea');
          if (inBox) syncMention(inBox); else closeMention();
        }
        // …and so does anything that is not the export chooser or its button
        if (popIs('export') && !(btn && /^export(-run|-response)?$/.test(btn.dataset.act || ''))) closeExportPick();
        if (popIs('projects') && !(btn && /^(filein|proj-file)$/.test(btn.dataset.act || ''))) closeProjPick();
        if (!btn) {
          const card = e.target.closest && e.target.closest('.card[data-thread]');
          if (card && card.dataset.thread !== PAGE_TARGET) focus(card.dataset.thread);
          // blank space in the comments pane un-focuses: the dim lifts and no
          // card is "the" card until the reader points at one again
          else if (D.focused && e.target.closest && e.target.closest('.pane[data-pane="comments"]')) {
            holdOff();   // pointing at nothing is still the reader pointing
            D.focused = null;
            D.el.comments.classList.remove('dim-others');
            D.shadow.querySelectorAll('.card.focused').forEach(c => c.classList.remove('focused'));
          }
          return;
        }
        const act = btn.dataset.act;
        if (act === 'mention') { insertMention(btn.dataset.handle); return; }
        const target = btn.dataset.target;
        const doAct = ACTS[act];
        if (doAct) { doAct(btn, target, e); return; }
        // …and the arms that are NOT a name and a call, which is why they are
        // still written out: an optimistic switch that renders before it
        // reports, three actions that share one handler, two cancels that share
        // another, and one that is conditional on a second attribute and
        // deliberately falls through when it is absent.
        if (act === 'track-changes') {
          // optimistic, like every other one-click switch here: content.js
          // repaints the page and hands the same answer straight back
          TC.on = btn.dataset.want === '1';
          render();
          cb('onTrackChanges')(TC.on);
          return;
        }
        // ---- the bots' proposed edits to this post -----------------------
        // Accept writes the markdown and the page reloads; Reject writes
        // nothing and is remembered ON THE RECORD, unlike the three chips
        // above whose "no" is a per-tab dismissal — a proposal the reader
        // turned down is something the bot has to be told about next turn.
        if (act === 'sg-yes' || act === 'sg-no' || act === 'sg-all') {
          doSuggest(act, target, btn.dataset.ts, btn.dataset.sg || '');
          return;
        }
        if (act === 'rename-no' || act === 'tag-no') { closeRowEditors(); return; }
        if (act === 'run-more') {
          const a = runAddr(btn);
          if (a) { D.runOpen[a.key] = true; render(); }
          return;
        }
        // An archive row with no session id is a row that is not a chat: it
        // falls through to nothing, which a table entry could not express.
        if (act === 'arch-open' && btn.dataset.sid) { openSession(btn.dataset.sid); return; }
      });

      D.el.tabs.addEventListener('click', e => {
        if (!isTrustedEvent(e)) return;
        const t = e.target.closest && e.target.closest('.tab');
        if (!t || t.disabled) return;
        holdOff();          // another tab is the reader doing something else
        D.tab = t.dataset.tab;
        paintTabs();
        landPending();      // a chat that arrived while this tab was hidden
        rememberTab();
        // the vault is global and written from other tabs and the quiz: what
        // is due here is asked for when the tab is opened, never cached from
        // the last time it was
        if (D.tab === 'memory') loadMemory();
      });

      // THE READER'S OWN SCROLL ends the hold — and only theirs. A `scroll`
      // listener cannot tell whose it is (holdInView writes scrollTop itself,
      // and so does every render), so the gestures are listened for instead:
      // a wheel, a drag on a touch screen, a Page Down. Those are the reader
      // doing something else by definition; a stream landing is not.
      const readerScroll = () => { if (D.hold) holdOff(); };
      const SCROLL_KEYS = ['PageUp', 'PageDown', 'Home', 'End', 'ArrowUp', 'ArrowDown'];
      D.el.comments.addEventListener('wheel', readerScroll, { passive: true });
      D.el.comments.addEventListener('touchmove', readerScroll, { passive: true });
      D.el.comments.addEventListener('keydown', e => {
        // …but not while they are typing INTO the held thread: an ArrowDown in
        // the composer is a caret move, not a scroll, and must not release it
        if (e.target && e.target.closest && e.target.closest('.composer')) return;
        if (SCROLL_KEYS.indexOf(e.key) !== -1) readerScroll();
      });
      // …and the same gestures let go of a landing kept at the foot
      // (D.footKeep), wherever it is: the panel's pane or a bubble's stack. A
      // mousedown on the scroller itself is a grab of its scroll bar.
      const footGesture = e => {
        if (footMode(D.footKeep) === 'none') return;
        const sc = footScroller(D.footKeep);
        const t = e.target;
        if (!sc || !t || !(t === sc || (sc.contains && sc.contains(t)))) return;
        if (e.type === 'mousedown' && t !== sc) return;
        if (e.type === 'keydown' && (SCROLL_KEYS.indexOf(e.key) === -1 || (t.closest && t.closest('.composer')))) return;
        moveFoot('letgo');
      };
      for (const type of ['wheel', 'touchmove', 'keydown', 'mousedown']) {
        D.shadow.addEventListener(type, footGesture, { capture: true, passive: true });
      }
      // a picture that finishes loading late grows what is under the landing
      D.shadow.addEventListener('load', () => keepFoot(), true);

      // A CHAT REVEALS ITS OLDER MESSAGES AS THE READER SCROLLS UP to the top
      // of its window (revealIfNearTop). The page chat scrolls in its own
      // pane; the library chat sits at the top of the pages pane. Only an
      // upward scroll counts — the last offset seen is kept per pane for that
      // comparison and nothing else — and a wheel turned upward on a pane
      // already at its top counts too, since that scroll never fires.
      const lastTop = new WeakMap();
      for (const pane of [D.el.chat, D.el.pages]) {
        if (!pane) continue;
        pane.addEventListener('scroll', () => {
          const was = lastTop.get(pane), now = pane.scrollTop;
          lastTop.set(pane, now);
          if (was != null && now < was) revealIfNearTop(pane);
        }, { passive: true });
        pane.addEventListener('wheel', e => {
          if (e.deltaY < 0 && pane.scrollTop <= 0) revealIfNearTop(pane);
        }, { passive: true });
      }

      D.el.conn.addEventListener('click', e => { if (isTrustedEvent(e) && D.conn === 'offline') reconnect(); });

      // the caret moved or the text changed: the @-menu follows both
      D.shadow.addEventListener('input', e => {
        const ta = e.target;
        // the notes title being typed: held in the model, so a repaint does not lose it
        if (docNotes && ta && ta.classList && ta.classList.contains('dntitle')) { docNotes.model.draft = ta.value; return; }
        if (ta && ta.tagName === 'TEXTAREA' && ta.closest && ta.closest('.composer[data-target="__edit__"]')) noteEditBox();
        if (ta && ta.tagName === 'TEXTAREA' && ta.closest && ta.closest('.composer')) {
          // a draft holds its composer open (the Send row) even after blur
          ta.closest('.composer').classList.toggle('has-draft', !!ta.value.trim());
          syncMention(ta);
          syncRoutes(ta);
          // the owner typed an inline /tk…(…): once, a quiet line says it publishes as a block of its own
          if (D.owner && D.tkBlockHint === 'unseen' && /\/tk/i.test(ta.value) && TKG.parseGaps(ta.value).some(g => g.form === 'inline')
            && tkHintMove('said')) setFootNote('info', TK_BLOCK_HINT_SAY);
        }
        // …and the tag menu follows the box it belongs to, the same way
        if (ta && ta.dataset && ta.dataset.act === 'tag-input') { D.pages.pick = 0; paintTagMenu(ta); }
        // a row's name or tags box keeps what is typed in D.pages.row, so a
        // refresh of the list while the box is not focused does not empty it
        if (ta && ta.dataset && /^(rename|tag)-input$/.test(ta.dataset.act || '')
            && rowEditMode(D.pages.row) !== 'none') moveRowEdit('type', { text: ta.value });
        // the artifact's brief lives in D.artifact as it is typed, the way a
        // composer's draft lives in D.drafts: a redraw while the box is not
        // focused (keepTyping only carries a FOCUSED box) must not empty it
        if (ta && ta.dataset && ta.dataset.role === 'artifact-brief') D.artifact.brief = ta.value;
      });
      // Clicking back into the tag box reopens the menu without a keystroke:
      // with the token under the caret empty it offers EVERY tag in use, as
      // colored chips — pick-from-existing, so reusing a tag never depends on
      // remembering it. (Opening the editor does this via focusRowEditor; this
      // covers a focus the reader gives back by hand, e.g. after Esc — and the
      // focus keepTyping gives back after a live refresh of the list, whose
      // rebuilt menu starts out hidden.)
      // choosing a character with an input method: a redraw asked for in the
      // meantime is held, and done the moment the character is chosen
      D.shadow.addEventListener('compositionstart', e => {
        const el = e.target;
        if (!el || (el.tagName !== 'TEXTAREA' && el.tagName !== 'INPUT')) return;
        if (imeMode(D.ime) !== 'none') moveIme('end');
        moveIme('start', el);
      });
      D.shadow.addEventListener('compositionend', () => {
        const was = imeMode(D.ime);
        if (was === 'none') return;
        moveIme('end');
        if (was === 'held') { render(); if (D.view === 'pages') renderPages(); }
      });
      D.shadow.addEventListener('focusin', e => {
        const el = e.target;
        if (el && el.dataset && el.dataset.act === 'tag-input') { D.pages.pick = 0; paintTagMenu(el); }
      });
      D.shadow.addEventListener('keyup', e => {
        if (!/^(Arrow|Home|End|PageUp|PageDown)/.test(e.key || '')) return;
        const ta = e.target;
        if (ta && ta.tagName === 'TEXTAREA' && ta.closest && ta.closest('.composer')) syncMention(ta);
      });

      // Enter/⌘↩ send rules live below; see the comment at the send branch
      D.shadow.addEventListener('keydown', e => {
        // a key a page made up is not the person's either: Enter here saves, sends and renames
        if (!isTrustedEvent(e)) return;
        // A key pressed while choosing a character with an input method is the
        // input method's: Enter there picks the character, it never sends, and
        // Esc there drops the half-made character, it never closes anything.
        if (composingKey(e)) return;
        // the notes title: Enter saves it, Esc leaves it as it was
        if (docNotes && e.target && e.target.classList && e.target.classList.contains('dntitle')) {
          if (e.key === 'Enter') { e.preventDefault(); docNotes.rename(); }
          else if (e.key === 'Escape') { e.preventDefault(); docNotes.cancelRename(); }
          return;
        }
        // WHILE THE MICROPHONE RECORDS FOR THIS BOX, the letter that opened it
        // (C, S or A — any of the three) FINISHES it: the words land and the
        // comment goes, or, with nothing said, nothing is added (micFinish).
        // A box being dictated into is not being typed into, so the letter is
        // not lost prose. The mic tap and Enter stop without sending.
        if (MIC.mode === 'recording' && !e.metaKey && !e.ctrlKey && !e.altKey && /^[csa]$/i.test(e.key || '')) {
          const c0 = e.target && e.target.closest && e.target.closest('.composer');
          if (c0 && c0.getAttribute('data-target') === MIC.target) { e.preventDefault(); micStop('finish'); return; }
        }
        // While the @-menu is open it owns the arrows, Enter, Tab and Esc —
        // and nothing else. ⌘↩ still sends: finishing a mention is not a
        // reason to hold a finished message back.
        if (D.mention && e.target && e.target.closest && e.target.closest('.composer')) {
          const m = D.mention;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : m.items.length - 1;
            m.index = (m.index + step) % m.items.length;
            paintMention();
            return;
          }
          // Shift+Enter is ALWAYS a new line, menu or no menu (2026-11-07):
          // it used to pick the highlighted name, so "hello @claude" +
          // Shift+Enter gave "hello @claude " and no new line — and in a
          // bubble the menu sits over the last message, so nothing on screen
          // said why. The menu closes and the key carries on to the newline
          // branch below.
          if (e.key === 'Enter' && e.shiftKey && !e.metaKey && !e.ctrlKey) closeMention();
          else if (e.key === 'Tab' || (e.key === 'Enter' && !e.metaKey && !e.ctrlKey)) {
            e.preventDefault();
            insertMention(m.items[m.index]);
            return;
          }
          if (e.key === 'Escape') {
            // one layer at a time: the menu, and the drawer stays open
            e.preventDefault();
            e.stopPropagation();
            closeMention();
            return;
          }
        }
        // A row's rename / tag box: Enter saves, Esc closes the editor and not
        // the drawer, and while the completion menu is up it owns the arrows,
        // Tab and Enter — exactly as the @-menu does in a composer.
        const pedit = e.target && e.target.dataset && /^(rename|tag)-input$/.test(e.target.dataset.act || '')
          ? e.target : null;
        if (pedit) {
          const tagging = pedit.dataset.act === 'tag-input';
          const items = tagging ? tagMatches(pedit) : [];
          const menuOpen = tagging && items.length
            && !(pedit.parentNode.querySelector('.tagmenu') || {}).hidden;
          if (menuOpen && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
            e.preventDefault();
            const step = e.key === 'ArrowDown' ? 1 : items.length - 1;
            D.pages.pick = (D.pages.pick + step) % items.length;
            paintTagMenu(pedit);
            return;
          }
          if (menuOpen && e.key === 'Tab') { e.preventDefault(); completeTag(items[D.pages.pick]); return; }
          if (e.key === 'Enter') {
            e.preventDefault();
            const { word } = tagging ? tagToken(pedit) : { word: '' };
            // Enter completes the highlighted suggestion when one is being
            // typed at, and otherwise saves — a menu row is never the whole
            // point of pressing Enter in a box you have finished filling in
            if (menuOpen && word) completeTag(items[D.pages.pick]);
            else if (tagging) saveTags(pedit.dataset.url);
            else saveRename(pedit.dataset.url);
            return;
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            if (menuOpen) { const m = pedit.parentNode.querySelector('.tagmenu'); m.hidden = true; m.innerHTML = ''; }
            else closeRowEditors();
            return;
          }
        }
        if (e.key === 'Escape') {
          e.stopPropagation();
          // already spent by content.js's handler (drawer.escape closed a layer)
          if (escUsed.has(e)) return;
          // a recording in progress is the innermost layer: Esc throws it away
          if (MIC.mode === 'asking' || MIC.mode === 'recording') { e.preventDefault(); micCancel(); return; }
          // Esc peels one layer at a time: whichever popover is open, then the
          // drawer itself
          if (rowEditMode(D.pages.row) !== 'none') { closeRowEditors(); return; }
          // Esc inside a bubble is about the bubble. It reaches this listener
          // rather than content.js's because the focus is in the bubble's own
          // composer, in this shadow root — and closing it must never fall
          // through to close(), which would take the shut panel's state with it
          if (bubbleOpen() && e.target && e.target.closest && e.target.closest('.bubble')) {
            // …and Esc in a message being edited there is about the EDIT: it
            // puts the message back as it was and leaves the bubble up
            const ed = e.target.closest('.composer[data-target="__edit__"]');
            if (ed && !e.shiftKey) { cancelEdit(); return; }
            // Shift+Esc means "all of them" wherever Esc means "this one" —
            // the same pair content.js's own handler offers
            if (e.shiftKey) hideAllBubbles();
            else hideBubble(e.target.closest('.bubble').getAttribute('data-thread'));
            return;
          }
          if (D.light) closeLight();
          else if (popIs('help')) closeHelp();
          else if (popIs('projects')) closeProjPick();
          else if (popIs('export')) closeExportPick();
          else if (popIs('models')) closeModels();
          else close();
          return;
        }
        if (e.key !== 'Enter') return;
        const c = e.target.closest && e.target.closest('.composer');
        if (!c) return;
        const target = c.getAttribute('data-target');
        // A COMMENT is usually one line, so in a thread composer plain Enter
        // sends and Shift+Enter makes a new line. Page chat and the library
        // are conversations, often long and often typed on a phone, so there
        // plain Enter is a new line and sending is deliberate: Shift+Enter or
        // ⌘/Ctrl+Enter — the same rule as the council web. ⌘/Ctrl+Enter sends
        // everywhere. (The reader asked for exactly this swap on 2026-09-09.)
        // …and only on a device WITHOUT a real keyboard (fineKeyboard, above):
        // with a mouse or trackpad present, Enter sends everywhere.
        const chatty = !KB && (target === PAGE_TARGET || target === LIBRARY_TARGET || target === '__edit__');
        const sends = (e.metaKey || e.ctrlKey) || (chatty ? e.shiftKey : !e.shiftKey);
        if (!sends) {
          // Shift+Enter that is not a send is a new line, written here rather
          // than left to the browser's default: the composer lives in a shadow
          // root on somebody else's page, and a page script that cancels
          // Enter would otherwise take the reader's new line with it.
          if (e.shiftKey && !e.defaultPrevented && e.target && e.target.tagName === 'TEXTAREA') {
            e.preventDefault();
            newLineIn(e.target);
          }
          return;
        }
        e.preventDefault();
        // the inline edit composer has its own save handler; ⌘↩ must hit that,
        // not post a fresh reply to a thread called "__edit__"
        if (target === '__edit__') { saveEdit(); return; }
        doSend(target);
      });
    }

    // Focusing a thread must always RESULT IN A CARD ON SCREEN. Clicking a
    // green highlight on the page is the case that forces it: content.js does
    // open → focus → scrollToThread, and a filed thread lives inside a section
    // that is collapsed by default, so without this the click would open the
    // drawer onto nothing. So a focus that names a resolved thread opens the
    // archive and unfolds that card — the reader arrives at the thread itself,
    // with its Reopen button, exactly as they would on a yellow highlight.
    function focus(id) {
      // A '__new__' hold being pointed at a real id is the thread the composer
      // just BECAME, not a change of subject: the server minted the id and
      // content.js is bringing us to it, which it does BEFORE the send's own
      // success path gets to re-point the hold. Promote it rather than release
      // it — guarded on the send actually being in flight, so a reader who
      // clicks a different highlight while a new comment is still going out
      // still gets what they asked for.
      if (D.hold === '__new__' && id && id !== '__new__' && inFlight('__new__')) D.hold = id;
      // otherwise a deliberate arrival at another thread — a highlight click,
      // a card click — is the reader doing something else, and ends the hold
      else if (D.hold && id !== D.hold) holdOff();
      const revealed = reveal(id);
      if (D.focused === id) { if (revealed) render(); return; }
      D.focused = id;
      if (revealed) render();
      else D.shadow.querySelectorAll('.card').forEach(c => c.classList.toggle('focused', c.dataset.thread === id));
      D.el.comments.classList.toggle('dim-others', !!D.focused);
      cb('onFocus')(id);
    }
    // ---- the thread you just wrote in stays the one you are looking at -----
    // THE REPORT. On a long PDF the reader types a comment, presses Send, and
    // the card leaves them: it goes back to its place in page order, loses the
    // spotlight, and reads like every other card in the column. They have lost
    // their bearings before the bot has even started, and when the answer does
    // land they cannot find it again without going back to the document and
    // clicking the right highlight.
    //
    // So a Send takes a HOLD on that thread. The hold is not a new affordance:
    // it is the focus the drawer already has (the `focused` card, the pane's
    // `dim-others`) plus one promise — that every render puts the card back
    // where the reader can see it, for as long as the hold lasts. The bot's
    // reply, and the typewriter draining it, therefore happen IN VIEW.
    //
    // It lasts "until the reader does something else", and that phrase is the
    // whole of the release rule: a deliberate act ends it (a click on another
    // thread or highlight, a scroll of their own, another tab, the pages
    // library, closing the drawer), and CONTENT ARRIVING NEVER DOES. That is
    // the distinction the reader asked for, and it is why the release hooks
    // hang off gestures rather than off renders or events.
    function holdOn(id) {
      // Only a COMMENT thread. Page chat and the library are single scrolling
      // conversations that already follow their own tail, and there is no card
      // to focus — setting `focused` to one of them would dim every card in
      // the comments pane and spotlight nothing.
      if (!id || id === PAGE_TARGET || id === LIBRARY_TARGET) return;
      D.focused = id;      // the spotlight the drawer already has
      D.hold = id;
    }
    function holdOff() { D.hold = null; }
    // Where a held card sits. A card that FITS goes to the top of the pane —
    // the same landing scrollToThread gives a highlight click, so arriving by
    // Send and arriving by click look like the same place. A card too tall to
    // fit is shown by its TAIL instead: on a long thread the words the reader
    // just wrote, and the answer arriving under them, are at the bottom of the
    // card, and top-aligning it would put both off screen. Recomputed on every
    // render, which is what makes it a hold rather than a one-time scroll.
    function holdInView() {
      if (!D.hold || !D.mounted || D.view === 'pages' || D.tab !== 'comments') return;
      const card = D.shadow.querySelector('.card[data-thread="' + cssq(D.hold) + '"]');
      if (!card) return;
      const box = D.el.comments;
      const cr = card.getBoundingClientRect(), br = box.getBoundingClientRect();
      const top = cr.top - br.top + box.scrollTop;
      const want = cr.height <= box.clientHeight - 16
        ? top - 8
        : top + cr.height - box.clientHeight + 8;
      box.scrollTop = Math.max(0, want);
    }

    // ---- landing at the foot of a conversation ----------------------------
    // The newest message of a thread is the one a reader is reading; going
    // back in time is scrolling UP from it. So opening
    // a chat puts the FOOT of its card at the bottom of its pane.
    // Returns whether it could (the card is drawn, on a pane that is showing).
    // Called only for the reader's own acts and for a chat that has just
    // arrived — never for a reply, a poll or a re-render, which leave the
    // pane exactly where the reader put it.
    function landAtFoot(target) {
      if (!D.mounted || !target) return false;
      const card = D.shadow.querySelector('.card[data-thread="' + cssq(target) + '"]');
      const pane = card && card.closest('.pane');
      if (!pane || pane.hidden) return false;
      const cr = card.getBoundingClientRect(), pr = pane.getBoundingClientRect();
      const foot = cr.bottom - pr.top + pane.scrollTop;
      pane.scrollTop = Math.max(0, foot - pane.clientHeight + 8);
      return true;
    }
    // A CHAT THAT HAS JUST ARRIVED owes the reader one landing at its foot —
    // but it can arrive while its pane is hidden (the reader is on Comments),
    // or before its messages have (a past chat being opened: the record
    // follows the switch). `D.land` is that one debt: a target, or null. Set
    // by a change of page and by leaving one chat for another (leaveChat);
    // paid, once, when the record lands (setPage), the drawer opens, or the
    // reader goes to the tab it is on.
    function landPending() {
      if (D.land && landAtFoot(D.land)) {
        const pane = footScroller({ kind: 'card', id: D.land });
        moveFoot('land', { kind: 'card', id: D.land, at: pane ? pane.scrollTop : null });
        D.land = null;
        watchFoot();
      }
    }

    // THE one function that changes D.footKeep (footMove refuses the illegal
    // moves). Letting go also stops watching what was under it.
    let footRO = null, footSeen = null;
    function moveFoot(move, arg) {
      D.footKeep = footMove(D.footKeep, move, arg);
      if (footMode(D.footKeep) === 'none' && footSeen) {
        try { footRO.unobserve(footSeen); } catch (_) { /* gone already */ }
        footSeen = null;
      }
      return D.footKeep;
    }
    // what the kept landing is ON (the content whose growth re-lands it), and
    // the scroller it scrolls
    function footContent(v) {
      if (!D.mounted || footMode(v) === 'none') return null;
      if (v.kind === 'card') return D.shadow.querySelector('.card[data-thread="' + cssq(v.id) + '"]');
      const box = bubbleEl(v.id);
      return box && box.querySelector('.bstack');
    }
    function footScroller(v) {
      const el = footContent(v);
      return el ? el.closest(v.kind === 'card' ? '.pane' : '.bbody') : null;
    }
    // the content under a kept landing is watched for a change of height (one
    // ResizeObserver; a redraw draws a new card, so it is watched afresh)
    function watchFoot() {
      const el = footContent(D.footKeep);
      if (el === footSeen) return;
      try {
        if (!footRO) footRO = new ResizeObserver(() => keepFoot());
        if (footSeen) footRO.unobserve(footSeen);
        footSeen = null;
        if (el) { footRO.observe(el); footSeen = el; }
      } catch (_) { /* no ResizeObserver: a picture's load still re-lands it */ }
    }
    // whether the kept place is at its foot right now (a card: its foot at
    // the bottom of its pane; a bubble: its scroller at the end)
    function footAtFoot(v, sc) {
      if (v.kind === 'bubble') return sc.scrollHeight - sc.scrollTop - sc.clientHeight < 24;
      const card = footContent(v);
      if (!card) return false;
      return Math.abs(card.getBoundingClientRect().bottom + 8 - sc.getBoundingClientRect().bottom) < 24;
    }
    // Land again, if a landing is being kept. A place that is gone, or not
    // showing (another tab, the bubble shut), or that the reader has scrolled
    // away from, lets the landing go.
    function keepFoot() {
      const v = D.footKeep;
      if (footMode(v) === 'none' || !D.mounted) return;
      const sc = footScroller(v);
      if (!sc) { moveFoot('letgo'); return; }
      if (v.at != null && Math.abs(sc.scrollTop - v.at) > 2 && !footAtFoot(v, sc)) { moveFoot('letgo'); return; }
      if (v.kind === 'card') {
        if (!landAtFoot(v.id)) { moveFoot('letgo'); return; }
      } else sc.scrollTop = sc.scrollHeight;
      moveFoot('land', { kind: v.kind, id: v.id, at: sc.scrollTop });
      watchFoot();
    }

    // Arriving at a thread means its TOP is at the top of the pane: the
    // blockquote and the first comment are what a highlight click promises,
    // and a card taller than the pane has no useful "center". The jump is
    // instant, not smooth — render() saves and restores scrollTop around every
    // rebuild, so a scroll still animating when a stream event lands would be
    // frozen wherever the animation happened to be.
    function scrollToThread(id) {
      if (!D.mounted || !id) return;
      // `cssq`, like every other attribute-selector site in this file. The
      // hand-rolled escape here missed the BACKSLASH, so an id containing one
      // would have built a selector that threw rather than one that missed.
      const card = D.shadow.querySelector('.card[data-thread="' + cssq(id) + '"]');
      if (!card) return;
      const box = D.el.comments;
      const top = card.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
      box.scrollTop = Math.max(0, top - 8);
    }
    // …whatever it takes to make `id` visible. Returns whether anything had to
    // change, so the caller knows a full render is needed rather than a class
    // toggle over the cards already drawn.
    function reveal(id) {
      const t = id ? threadById(id) : null;
      if (!t) return false;
      let changed = false;
      // "whatever it takes to make this thread visible" — and a pill hiding
      // it is one of the things in the way. A highlight clicked on the page
      // must always open its card, so the pill stands aside (back to All, not
      // remembered: the reader did not choose it) rather than swallowing the
      // click.
      if (!inPill(t)) { setCommentPill('all', 'restore'); changed = true; }
      if (!isResolved(t)) return changed;
      if (!D.resolvedOpen) { D.resolvedOpen = true; changed = true; }
      if (!D.resolvedCards[id]) { D.resolvedCards[id] = true; changed = true; }
      if (D.tab !== 'comments') { D.tab = 'comments'; paintTabs(); changed = true; }
      return changed;
    }

    function note(target, text, err, dismissable) {
      const key = target == null ? PAGE_TARGET : target;
      if (text) D.notes[key] = { text, err: !!err, dismissable: !!dismissable };
      else delete D.notes[key];
      render();
    }

    // ---- a thread's request out (THREAD_REQS) -------------------------------
    // THE one function that changes D.threadReq (threadReqMove refuses a
    // second request while one is out, and an answer with none out).
    function threadReq(id) { return threadReqOf(D.threadReq[id]); }
    function setThreadReq(id, next) {
      const to = threadReqMove(D.threadReq[id], next);
      if (to === 'none') delete D.threadReq[id]; else D.threadReq[id] = to;
      return to;
    }

    // ---- a chat's turn (TURN_MODES) ----------------------------------------
    // THE one function that changes D.turns (turnMove refuses the illegal
    // moves). A turn that is over takes its half-typed streams with it; a wait
    // ending is SILENT — the reply that arrived is the only "ready" anyone
    // needs. The caller renders.
    function moveTurn(target, move, arg) {
      if (target == null || target === '') throw new Error('turn: no target');
      D.turns[target] = turnMove(D.turns[target] || null, move, arg, move === 'hear' ? null : ++D.turnClock);
      if (turnMode(D.turns[target]) === 'idle') {
        for (const k of Object.keys(D.streams)) if (D.streams[k].target === target) delete D.streams[k];
      }
      return D.turns[target];
    }
    const turnOf = target => turnMode(D.turns[target]);
    const turnStamp = target => (D.turns[target] && D.turns[target].at) || 0;
    // working or stopping: a bot is on it, the chip shows
    const turnBusy = target => { const m = turnOf(target); return m === 'working' || m === 'stopping'; };
    // every chat whose turn is in one of `modes`
    const turnsIn = (...modes) => Object.keys(D.turns).filter(k => modes.indexOf(turnOf(k)) !== -1);
    // Level the chats in `scope` ('page': this page's chat and threads;
    // 'library': the library chat) with the companion's own record of what is
    // running (GET /page `turns`). `asked` is turnAsk() sampled before the
    // request left: a chat that has moved since knows better than the answer.
    function setTurns(record, asked, scope) {
      if (!Array.isArray(record)) return false;   // an older companion: nothing to go on
      const lib = scope === 'library';
      const rows = record.map(r => (r && lib ? { ...r, target: LIBRARY_TARGET } : r));
      const inScope = k => (lib ? k === LIBRARY_TARGET : k !== LIBRARY_TARGET);
      const moves = turnPlan(D.turns, rows, inScope, Number(asked) || 0);
      for (const [k, move, arg] of moves) moveTurn(k, move, arg);
      if (moves.length) render();
      return moves.length > 0;
    }
    // The companion cannot be reached: every chat with a turn under way says
    // so instead of spinning, and the next record that does arrive decides.
    function loseTurns() {
      const hit = turnsIn('waiting', 'working', 'stopping');
      for (const k of hit) moveTurn(k, 'lose');
      return hit.length > 0;
    }

    // What the wait actually says. The companion knows WHY the turn has not
    // started — the bridge is being woken (ten or twenty seconds, cold), or
    // another page has the floor — and saying which is the difference between
    // a wait that looks alive and one that looks broken. An older companion
    // sends no `wait` field and gets the word it always used.
    function waitText(res, key) {
      if (res.wait === 'bridge_starting') return 'waking the agents…';
      // Every other wait says exactly WHY, from what the companion sent with
      // it (`wait_detail`). 'busy' is THIS page still talking — a page's chat
      // and its threads are one conversation, so its turns take turns.
      // 'pool_busy' is the cap: every agent is busy with another chat.
      // 'project_busy' is another page of the same council project, which
      // has one agent so its file edits never collide.
      const d = res.wait_detail || {};
      if (res.wait === 'busy') {
        const names = (Array.isArray(d.agents) ? d.agents : [])
          .map(a => String(a).charAt(0).toUpperCase() + String(a).slice(1));
        const who = names.length ? names.join(' and ') : 'the bots';
        if (d.target && key != null && d.target !== key) {
          return `waiting for ${who} to finish a reply in ${d.target === PAGE_TARGET ? 'the page chat' : 'another thread'} on this page…`;
        }
        return `waiting for ${who} to finish your previous message here…`;
      }
      if (res.wait === 'pool_busy') {
        return d.running
          ? `waiting: ${d.running} chats already running — yours starts when one finishes…`
          : 'waiting: every agent is busy with another chat…';
      }
      if (res.wait === 'project_busy') return 'waiting for another page of this project to finish (one at a time per project)…';
      if (res.position > 1) return `queued (#${res.position})`;
      return 'queued…';
    }

    // WHICH COPY OF A COMPOSER IS THE LIVE ONE. A thread can have two on the
    // page at once — the panel's card, and a bubble beside its highlight —
    // and they are the same composer in every way that matters (one draft, one
    // address, one Send). What differs is which the reader's hands are in: a
    // bubble is only ever up while the panel is shut, so while it holds this
    // thread it IS the thread's composer, and a bare shadow-wide query would
    // hand back the shut panel's copy and empty the wrong box on send.
    const scopeFor = target => bubbleEl(target) || D.shadow;
    const composerBox = target => D.mounted
      && scopeFor(target).querySelector('.composer[data-target="' + cssq(target) + '"] textarea');

    // OPTIMISTIC SEND. Everything the user can see happens before the first
    // `await`: the message is appended to its thread, the composer empties, and
    // the render lands. Only then does the slow half run — content.js re-reads
    // the page and may fetch a .docx before the POST even starts, which is what
    // made a send feel broken and made people click Send twice.
    //
    // Which is the other half of the fix: a second click has nothing to send
    // (the box is empty) and the same-tick latch catches the pathological case
    // where two events fire off one gesture. One gesture, one POST.
    function doSend(target) {
      if (!target || target === '__edit__') return;
      if (D.sendLock[target]) return;
      // a brand-new thread must not be created twice while its id is in flight
      if (target === '__new__' && inFlight(target)) return;
      // THE MICROPHONE IS STILL WORKING FOR THIS BOX. Enter (or Send) while it
      // records is the reader saying "that's all, send it": the recording
      // FINISHES — the words land, made terse where long, and are sent, or
      // with nothing said nothing is added — exactly as the hotkey letter
      // does. Sending now would file the box without the words — for a
      // strikeout, an empty note — and strand the transcript in a draft
      // nobody sees. Asking, stopping, transcribing and tidying are the same
      // wait, with nothing to stop. The mic tap alone stops without sending.
      if (MIC.target === target && MIC.mode !== 'idle') { micStop('finish'); return; }
      D.sendLock[target] = true;
      try {
        harvestDrafts();
        dictSet(target, null);   // what is sent is what is in the box; no swap after
        const text = (D.drafts[target] || '').trim();
        // …except a strikeout being filed, whose quote IS the message. Every
        // other empty Send is a slip of the hand and does nothing, as before.
        const bare = !text && target === '__new__' && D.pending && D.pending.mark === 'strike';
        if (!text && !bare) return;
        // `/lasso …` is a COMMAND, not a message: it searches what the reader
        // has and offers the matches above this composer. Nothing is sent to
        // anybody, nothing is stored, and the box empties the way it does for
        // a send — because the words have been acted on.
        // `/help` opens the popup of what can be typed here. Nothing is sent
        // and nothing is stored; the box empties because it was acted on.
        if (HELP_CMD.test(text)) {
          delete D.drafts[target];
          const box = composerBox(target);
          if (box) box.value = '';
          openHelp(target);
          return;
        }
        if (LASSO_CMD.test(text)) {
          delete D.drafts[target];
          const box = composerBox(target);
          if (box) box.value = '';
          doLasso(target, text.replace(LASSO_CMD, '').trim());
          return;
        }
        const btn = D.mounted && scopeFor(target).querySelector('.composer[data-target="' + cssq(target) + '"] .send');
        if (btn) btn.disabled = true;          // released by the render below
        // Where this one goes, decided while the words are still here: a tag in
        // the text, else the pill, else the thread's sticky address. Sending
        // also SETTLES the row — a message that typed "@codex" leaves Codex lit,
        // so the next untagged reply goes where the reader can see it will.
        const route = routeNow(target);
        // (Page chat never holds Note — routeNow already read it as All.)
        D.routes[target] = route;
        // …and the thread the reader just wrote in becomes the one they are
        // looking at, and stays it while the answer arrives (holdOn). The
        // spotlight is the focus the drawer already has; a new thread is
        // focused as '__new__' already and is re-pointed at its real id in
        // deliver() the moment the server mints one.
        holdOn(target);
        // …and whether it also goes into my notes on this document: decided now, like the route, so a retry sends what was meant
        const notes = target === '__new__' && !bare && !(D.pending && D.pending.mark === 'strike') && !!docNotes && docNotes.wants(route);
        deliver(target, queueSend(target, text, route, notes ? ((docNotes.notes && docNotes.notes.entries) || 0) + 1 : 0));
      } finally {
        delete D.sendLock[target];
      }
    }

    // ---- lasso: the three acts --------------------------------------------
    //
    // `/lasso <words>` searches; `/lasso ~/path/to/a.pdf` attaches that file
    // straight away, because a reader who has typed a path has already chosen
    // (the companion still checks it is a real, readable file of theirs).
    // Attaching and detaching go through the companion, which owns the digest
    // files — this drawer never writes anything to disk.
    const LASSO_CMD = /^\/lasso\b\s*/i;
    // The library is a pane of its own with a renderer of its own, and the
    // chips live above ITS composer as well — so a repaint here is whichever
    // of the two the reader is looking at.
    const lassoPaint = () => { if (D.view === 'pages') renderLibrary(); else render(); };
    // a link anywhere in the words makes it a LINK lasso (the companion's own
    // test is lasso.urlsIn; this is the same question asked of the same text)
    const LASSO_LINK = /\bhttps?:\/\/\S/i;
    let lassoDoneTimer = 0;
    async function doLasso(target, query) {
      clearTimeout(lassoDoneTimer);
      D.lasso = { ...D.lasso, target, query, results: [], head: '', err: '', done: '', searching: target };
      lassoPaint();
      let r = null;
      try { r = await cb('onLasso')(query); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (D.lasso.searching !== target || D.lasso.query !== query) return;  // overtaken
      D.lasso.searching = '';
      // THE WORDS AFTER THE LINK. "/lasso https://… can you see the page?" is
      // a link to fetch AND a question; the companion takes the link and hands
      // the question back as `rest`.
      const rest = String((r && r.rest) || '').trim();
      // A LINK the reader typed is not an offer to weigh up: they named the
      // thing, and naming it IS the click. So it attaches on the spot and the
      // question goes out as an ordinary message (doLassoLinks). A word search
      // and a bot's `lasso:` still offer, and attach nothing without a click.
      if (r && r.ok !== false && LASSO_LINK.test(query)) {
        await doLassoLinks(target, query, r, rest);
        return;
      }
      lassoRestBack(target, rest);
      if (!r || r.ok === false) {
        D.lasso.err = (r && r.error) || 'that search could not be run';
        lassoPaint();
        return;
      }
      // a PATH the reader typed is not an offer to consider — it is the file
      // they meant, so it attaches on the spot
      if (r.path && (r.results || []).length === 1) {
        D.lasso = { ...D.lasso, target: '', query: '', results: [], head: '', err: '' };
        await doAttach('file', r.path);
        return;
      }
      D.lasso.results = r.results || [];
      D.lasso.head = r.head || '';
      D.lasso.err = r.error || '';
      lassoPaint();
    }
    // The words go back into the box they came from, unsent — for a search
    // (nothing is attached until a click) and for a link that failed (the
    // question is about a page the bots will not have). A box the reader has
    // already started typing in again is left alone.
    function lassoRestBack(target, rest) {
      if (!rest) return;
      const box = composerBox(target);
      if ((box ? box.value : D.drafts[target] || '').trim()) return;
      D.drafts[target] = rest;
      if (box) {
        box.value = rest;
        const comp = box.closest('.composer');
        if (comp) comp.classList.add('has-draft');
      }
    }
    // `/lasso <link> [words]`: attach what each link brought back, through the
    // same doAttach the attach button uses, then send the words through the
    // same doSend a typed message uses — AFTER the attach, so the bots' turn
    // carries it. A link that is the page the reader is on comes back with no
    // row (the bots have it already) and is simply skipped. If anything failed
    // the box stays with the reason on it, and the words go back unsent.
    async function doLassoLinks(target, query, r, rest) {
      const rows = (r.results || []).slice();
      const good = rows.filter(x => x && !x.failed && x.id);
      D.lasso.results = rows;
      D.lasso.head = r.head || '';
      D.lasso.err = '';
      lassoPaint();
      const titles = [];
      for (const row of good) {
        await doAttach(row.kind, row.id);
        if (D.lasso.target !== target || D.lasso.query !== query) return;  // overtaken
        if (D.lasso.err) break;
        titles.push(row.title || row.id);
      }
      const failed = rows.some(x => x && x.failed) || (!good.length && !!r.error);
      if (D.lasso.err || failed) {
        if (!D.lasso.err && !D.lasso.head) D.lasso.err = r.error || 'that link could not be fetched';
        lassoRestBack(target, rest);
        lassoPaint();
        return;
      }
      const done = titles.length
        ? 'attached ' + titles.map(t => '“' + t + '”').join(', ')
        : String(r.head || '').replace(/^lasso · /, '') || 'nothing to attach';
      D.lasso = { ...D.lasso, target, query: '', results: [], head: '', err: '', done };
      lassoPaint();
      if (rest) lassoSend(target, rest);
      clearTimeout(lassoDoneTimer);
      lassoDoneTimer = setTimeout(() => {
        if (D.lasso.done !== done || D.lasso.target !== target) return;
        D.lasso = { ...D.lasso, target: '', done: '' };
        lassoPaint();
      }, lassoDoneMs);
    }
    let lassoDoneMs = 4000;
    // The words, sent exactly as if typed: they go into the box and doSend
    // takes them from there, so @-mentions, the route pills, the optimistic
    // copy and the dedupe all behave as they do for a typed message. A box the
    // reader has started typing in again is theirs, and is not sent.
    function lassoSend(target, rest) {
      const box = composerBox(target);
      if ((box ? box.value : D.drafts[target] || '').trim()) return;
      D.drafts[target] = rest;
      if (box) box.value = rest;
      doSend(target);
    }
    async function doAttach(kind, id) {
      if (!kind || !id) return;
      D.lasso.busy = String(id);
      lassoPaint();
      let r = null;
      try { r = await cb('onLassoAttach')(kind, id, D.view === 'pages'); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.lasso.busy = '';
      // the row that was just taken comes off the offer list: it is on the
      // strip now, and two places saying the same thing is how a reader ends
      // up attaching one thing twice
      if (r && r.ok) D.lasso.results = (D.lasso.results || []).filter(x => String(x.id) !== String(id));
      // a refusal of OURS replaces the search's own line: "3 matches" over a
      // row that would not attach is the reader reading the wrong sentence
      else { D.lasso.err = (r && r.error) || 'that could not be attached'; D.lasso.head = ''; }
      if (D.view === 'pages') await loadLibrary();
      lassoPaint();
    }
    async function doAttachAll(rows) {
      for (const row of rows || []) {
        // one at a time and in order: each writes a digest file, and a failure
        // half way through must leave the ones before it attached
        await doAttach(row.kind, row.id);
        if (D.lasso.err) break;
      }
    }
    async function doDetach(p) {
      if (!p) return;
      D.lasso.busy = String(p);
      lassoPaint();
      let r = null;
      try { r = await cb('onLassoDetach')(p, D.view === 'pages'); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.lasso.busy = '';
      if (!r || r.ok === false) { D.lasso.err = (r && r.error) || 'that could not be detached'; D.lasso.head = ''; }
      if (D.view === 'pages') await loadLibrary();
      lassoPaint();
    }

    // The synchronous half: the message becomes a pending message, the composer
    // is emptied, the last error line goes.
    function queueSend(target, text, route, notesAt) {
      const list = D.outbox[target] || (D.outbox[target] = []);
      const twins = list.filter(e => e.text === text).length;
      // `route` rides the entry rather than being recomputed on delivery: a
      // retry minutes later must go where the message was addressed when it was
      // written, not where the pill happens to point by then.
      // `notesAt`: the notes entry count this comment makes (0: it does not go into the notes)
      const entry = { id: 'o-' + (++outSeq), text, route: route || '', notesAt: notesAt || 0, state: 'sending', error: '',
                      seen: countSame(target, text) + twins };
      list.push(entry);
      closeMention();   // the message has gone; there is nothing left to complete
      delete D.drafts[target];
      delete D.notes[target];
      const box = composerBox(target);
      if (box) box.value = '';
      render();
      return entry;
    }

    function dropOutbox(target, entry) {
      const list = D.outbox[target];
      if (!list) return;
      const i = list.indexOf(entry);
      if (i >= 0) list.splice(i, 1);
      if (!list.length) delete D.outbox[target];
    }

    // The asynchronous half. Retry re-enters here with the same entry, so this
    // is also the whole retry path.
    async function deliver(target, entry) {
      // born 'sending' (enqueue), or moved back to it by retrySend — never here
      // Where this chat's turn stood, sampled BEFORE the await: anything that
      // moves it while the POST is out means the bots started (or finished)
      // first and "queued…" is already false. A brand-new thread has no id and
      // no history yet, so its window is open exactly while its minted id has
      // never been named by a turn event.
      const since = target === '__new__' ? 0 : turnStamp(target);
      let res;
      try {
        res = target === '__new__'
          ? await cb('onSave')({ ...D.pending, text: entry.text, route: entry.route, ...(entry.notesAt ? { notes: true } : {}) })
          // the library is a page chat on a page nobody is standing on, so the
          // send says WHICH page rather than letting content.js assume this one
          : target === LIBRARY_TARGET
            ? await cb('onLibraryReply')(entry.text, entry.route)
            : await cb('onReply')(target, entry.text, entry.route);
      } catch (e) {
        res = { ok: false, error: String((e && e.message) || e) };
      }
      if (!res || res.ok === false) {
        // the text stays exactly where the user can see it, with a way to send
        // it again — never silently back in a box they have stopped looking at
        moveOutbox(entry, 'failed', (res && res.error) || SEND_FAIL);
        render();
        return;
      }
      // Success. The record now holds the server's own copy (content.js pushed
      // it, idempotently — a {deduped:true} answer echoes the message that was
      // already there, and pushing it twice is what that guard is for), so the
      // pending copy simply goes.
      dropOutbox(target, entry);
      // the notes line follows: the entry shows once the companion has added it; a first comment on a document makes its record, so a tick that was absent may appear now
      if (target === '__new__' && docNotes) { if (entry.notesAt) docNotes.settle(entry.notesAt); else docNotes.recheck(); }
      // a fresh thread's status chip has to land on the id the SERVER minted
      // (content.js normalises /thread's {ok, thread} into thread_id; accept
      // the raw {thread:{id}} shape too so neither side can drift silently)
      const newId = (res.thread_id || (res.thread && res.thread.id)) || null;
      if (target === '__new__') {
        D.pending = null;
        // a new comment started in a bubble STAYS in that bubble: the same
        // box, the same place, now the real thread's — so the bots' answer
        // arrives where the reader is looking
        if (newId) rekeyBubble(NEW_ID, newId);
        // the spotlight follows the thread the composer just became
        if (D.focused === '__new__') D.focused = newId;
        // …and the pill row counts it as on screen: the reader was looking at
        // it as a composer, so a new comment that does not fit the pill it was
        // written under is HELD there ("Moved to …"), never silently missing
        if (newId) D.pillShown[newId] = true;
        // …and the Send's hold with it: the card the reader is watching is
        // about to be re-rendered under a real id, in page order
        if (D.hold === '__new__') D.hold = newId;
        // …and so does the pill row: the address the reader picked for the
        // first comment is this thread's address now
        if (newId && D.routes.__new__) D.routes[newId] = D.routes.__new__;
        delete D.routes.__new__;
      }
      const key = target === '__new__' ? newId : target;
      // The companion took the message but will not summon the bots for this
      // sender (a guest with no bot access, or a companion started
      // --no-agents). That is not a failed send — the message is saved — so it
      // is said next to the composer and nothing is rolled back.
      // A refusal is a message about this send and outranks any wait: it says
      // why the bots are not coming, and must never be dressed up as "queued".
      if (res.reason) note(key == null ? null : key, res.reason, true);
      else if (!res.queued) note(target === '__new__' ? null : target, null);
      else if (key != null && turnStamp(key) === since && canTurnMove(D.turns[key], 'wait')) {
        delete D.notes[key];   // the wait replaces whatever was said last time
        moveTurn(key, 'wait', { text: waitText(res, key) });
        render();
      } else render();   // the turn is already under way, or already over: say nothing
    }

    const findOut = (target, id) => outboxFor(target).find(e => e.id === id) || null;

    function retrySend(target, id) {
      const e = findOut(target, id);
      if (!canOutboxMove(e, 'sending')) return;
      // its baseline may have moved while it sat there failed
      e.seen = countSame(target, e.text) +
        outboxFor(target).filter(x => x !== e && x.text === e.text && x.state === 'sending').length;
      moveOutbox(e, 'sending');
      render();
      deliver(target, e);
    }

    // Discard = "I will deal with this myself": the text goes back into the
    // composer rather than into the bin, on top of whatever is already there.
    function discardSend(target, id) {
      const e = findOut(target, id);
      if (!e) return;
      dropOutbox(target, e);
      harvestDrafts();
      const cur = D.drafts[target] || '';
      const text = cur ? e.text + '\n\n' + cur : e.text;
      D.drafts[target] = text;
      // the LIVE textarea too, not just the draft: render() harvests the DOM
      // before it rebuilds it, and an empty box would delete the draft again
      const live = composerBox(target);
      if (live) live.value = text;
      render();
      const box = composerBox(target);
      if (box) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    }

    // ── copying a message out ──────────────────────────────────────────────
    // Two flavours, always: the RENDERED html, so a paste into a document keeps
    // the links live and the lists lists; and the raw markdown the author
    // actually wrote, so a paste into a text field is what was typed rather
    // than a flattened rendering of it. (The council does the same —
    // frontends/council/assets/app.js copyMessage.)
    //
    // The drawer runs inside arbitrary pages, plenty of them plain http, where
    // navigator.clipboard does not exist at all — so there is a second path
    // that puts BOTH flavours on the clipboard through a `copy` event on a
    // textarea of the drawer's own, inside the shadow root. The host page's
    // DOM is never touched, and neither is its clipboard handling.
    function copyFlavours(reply) {
      // Usually one block; a folded "▸ more" answer is TWO halves of the same
      // message, and copy hands back the message — folded or not, head and
      // tail, in the order they were written.
      const cts = [...reply.querySelectorAll('.ctext.md')];
      if (!cts.length) return null;
      const html = [], text = [];
      for (const ct of cts) {
        // the Run bar and whatever the last run printed are chrome the drawer
        // drew, not words anybody wrote: they do not travel
        const clone = ct.cloneNode(true);
        clone.querySelectorAll('.runbox').forEach(n => n.remove());
        const raw = ct.getAttribute('data-raw');
        html.push(clone.innerHTML);
        text.push(raw == null ? clone.textContent : raw);
      }
      return { html: html.join(''), text: text.join('\n\n') };
    }
    function legacyCopy(html, text) {
      if (!D.el.panel || typeof document.execCommand !== 'function') return false;
      const ta = mk('textarea');
      ta.value = text;
      ta.setAttribute('style', 'position:fixed;top:-9999px;left:-9999px;opacity:0');
      ta.addEventListener('copy', e => {
        if (!e.clipboardData) return;
        e.preventDefault();
        // (a null html is plain text only: an empty text/html flavour can make a
        // rich field paste nothing)
        if (html != null) e.clipboardData.setData('text/html', html);
        e.clipboardData.setData('text/plain', text);
      });
      const prev = D.shadow.activeElement;
      D.el.panel.appendChild(ta);
      let ok = false;
      try {
        ta.focus();
        ta.select();
        ok = document.execCommand('copy');
      } catch { ok = false; }
      ta.remove();
      // whatever the reader was typing in stays what they were typing in
      if (prev && typeof prev.focus === 'function') prev.focus();
      return ok;
    }
    let copyTimer = null;
    // Said on the button itself, in the drawer's own grammar: this UI renders
    // inside somebody else's page and has nowhere to put a toast.
    //
    // Painted on the live node AND remembered in D.copied, because the two
    // failure modes are opposite ones: a full render() during the window would
    // throw a DOM-only confirmation away (a stream landing in another thread
    // rebuilds both panes, and that is exactly when somebody is copying), and
    // a state-only one would cost a render per click. So: paint now, and let
    // replyHtml re-emit it if the pane is rebuilt under us.
    // a quoted attribute-selector value only has to escape " and \
    const cssEsc = s => String(s == null ? '' : s).replace(/["\\]/g, '\\$&');
    function paintCopied(btn, ok) {
      if (!btn) return;
      btn.textContent = ok == null ? COPY_GLYPH : (ok ? '✓' : '✕');
      btn.classList.toggle('done', ok === true);
      btn.title = ok == null ? COPY_TIP : (ok ? 'copied' : COPY_FAIL);
    }
    // whichever button is live NOW: the clipboard settles a beat after the
    // click, and a render() in that beat replaces the node that was pressed
    const liveCopyBtn = key => (key && D.mounted
      ? D.shadow.querySelector(`[data-copykey="${cssEsc(key)}"]`) : null);
    function markCopied(btn, ok) {
      const key = btn.getAttribute('data-copykey');
      D.copied = key ? { key, ok: !!ok } : null;
      paintCopied(liveCopyBtn(key) || btn, !!ok);
      clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        D.copied = null;
        paintCopied(liveCopyBtn(key), null);
      }, COPY_HOLD);
    }
    function doCopy(btn) {
      const reply = btn.closest('.reply');
      const f = reply && copyFlavours(reply);
      if (!f) return;
      const nav = navigator;
      const rich = nav.clipboard && typeof nav.clipboard.write === 'function' &&
        typeof root.ClipboardItem === 'function' && typeof root.Blob === 'function';
      if (rich) {
        let item = null;
        try {
          item = new root.ClipboardItem({
            'text/html': new root.Blob([f.html], { type: 'text/html' }),
            'text/plain': new root.Blob([f.text], { type: 'text/plain' }),
          });
        } catch { item = null; }
        if (item) {
          nav.clipboard.write([item]).then(
            () => markCopied(btn, true),
            () => markCopied(btn, legacyCopy(f.html, f.text)));
          return;
        }
      }
      markCopied(btn, legacyCopy(f.html, f.text));
    }

    // THE one function that changes D.edit (editMove refuses the illegal
    // moves). Ending an edit also lets go of a bubble width held for it.
    function moveEdit(move, arg) {
      D.edit = editMove(D.edit, move, arg);
      if (editMode(D.edit) === 'none' && D.mounted) {
        D.shadow.querySelectorAll('.bubble[data-edit-held]').forEach(b => {
          if (b.style.width === b.getAttribute('data-edit-held')) b.style.width = '';
          b.removeAttribute('data-edit-held');
        });
      }
      return D.edit;
    }
    // The editor, drawn in place of a message's words by whatever draws the
    // message (replyHtml in the panel, bubbleCardHtml in a bubble) — so a
    // redraw draws it again, with the draft. Its Save/Cancel are ordinary
    // actions (ACTS 'edit-save' / 'edit-cancel').
    function editBoxHtml(ed) {
      return `<div class="ctext editing"><div class="composer" data-target="__edit__">
        <textarea rows="2">${esc(ed.text)}</textarea>
        <div class="crow"><span class="hint"></span><button class="cancel" type="button" data-act="edit-cancel">Cancel</button><button class="send" type="button" data-act="edit-save">Save</button></div></div></div>`;
    }
    // THE box the reader is editing in. The panel's panes are drawn even while
    // the panel is shut, so a message being edited in a bubble has a second,
    // hidden copy of the box in the panel: the one with the focus is the one,
    // else the one on show (the bubble's while the panel is shut, the panel's
    // while it is open). Never simply the first in the page — that was the
    // hidden copy, and Save saved its text instead of what was typed.
    function editBox() {
      if (!D.mounted) return null;
      const all = [...D.shadow.querySelectorAll('.composer[data-target="__edit__"] textarea')];
      if (all.length < 2) return all[0] || null;
      const here = D.shadow.activeElement;
      if (here && all.indexOf(here) !== -1) return here;
      return all.find(b => !!(b.closest && b.closest('.bubble')) === !D.opened) || all[0];
    }
    // what is in the box right now, into the value — a redraw, a save and an
    // input event all read it this way
    function noteEditBox() {
      const ta = editBox();
      if (!ta || editMode(D.edit) !== 'open') return;
      let start = null, end = null;
      try { start = ta.selectionStart; end = ta.selectionEnd; } catch (_) { /* no selection */ }
      moveEdit('type', { text: ta.value, start, end });
    }
    function focusEditBox() {
      const ta = editBox();
      if (!ta || editMode(D.edit) !== 'open') return;
      try { ta.focus({ preventScroll: true }); } catch (_) { ta.focus(); }
      try { ta.setSelectionRange(D.edit.start, D.edit.end); } catch (_) { /* no selection */ }
    }

    function startEdit(btn) {
      const reply = btn.closest('.reply');
      const target = btn.dataset.target, ts = btn.dataset.ts;
      if (!reply || !target || ts == null) return;
      // One edit at a time: a ✎ pressed while another message is open hands
      // the focus back to the box already open, rather than a second box.
      if (editMode(D.edit) === 'open') { focusEditBox(); return; }
      const body = reply.querySelector('.ctext');
      // A bubble is as wide as its words (width: max-content), so swapping a
      // message for a textarea would narrow it and shift its edges under the
      // reader. Its width is held where it was until the edit is over.
      // (A bubble the reader has sized already has a width of its own.)
      const bub = reply.closest('.bubble');
      const held = bub && !bub.style.width ? bub.getBoundingClientRect().width + 'px' : '';
      if (held) { bub.style.width = held; bub.setAttribute('data-edit-held', held); }
      // The RAW stored text, never the rendered DOM. Messages are markdown on
      // screen now, so reading textContent back would hand the user their own
      // sentence with the syntax stripped out — and then save that as the
      // message. The record is the only source of truth for an editor.
      const author = reply.getAttribute('data-author') || '';
      const msg = findMsg(target, ts, author);
      const old = msg && msg.text != null ? String(msg.text)
        : (body ? body.textContent : '');
      moveEdit('start', { target, ts, author, text: old });
      render();
      focusEditBox();
    }
    function cancelEdit() {
      if (editMode(D.edit) !== 'open') return;
      moveEdit('cancel');
      render();
    }
    async function saveEdit() {
      if (editMode(D.edit) !== 'open') return;
      noteEditBox();
      const ed = D.edit;
      const v = ed.text.trim();
      if (!v) return;
      const r = await cb('onEdit')(ed.target, ed.ts, v);
      if (r && r.ok === false) { note(ed.target, r.error || 'edit failed', true); return; }
      // the box may have been cancelled, or left, while the save was on its way
      if (!isEditOf(D.edit, ed.target, { ts: ed.ts, author: ed.author })) return;
      moveEdit('save');
      render();
    }

    // ---- checklists -------------------------------------------------------
    // A tick is a message edit the companion performs: it rewrites the Nth
    // "- [ ]" in that message and hands the whole new body back, which is what
    // gets rendered. So the truth is always the message text — a refetch, a
    // second tab and a reload all show the same ticks with no client state.
    //
    // Optimistic in between: the box has already moved (this runs on `change`),
    // the label greys immediately, and a refusal puts both back.
    //
    // A timestamp is how a message is addressed, but it is NOT an identity: the
    // companion stamps in whole milliseconds and two messages regularly share
    // one — a bot's tool summary and the answer it belongs to always do, and a
    // reply can land in the same tick as the message before it. So the row's
    // own author (and the fact that a rendered answer is never the tools row
    // beside it) breaks the tie; otherwise the editor would open on somebody
    // else's sentence and the checklist would tick in the wrong message.
    function findMsg(target, ts, author) {
      // msgListFor knows about the library as well as this page's threads —
      // a code block in the library chat is addressed exactly like any other
      const list = msgListFor(target) || [];
      const hits = list.filter(m => m && m.ts === ts);
      if (hits.length < 2) return hits[0] || null;
      const same = a => String(a || '').toLowerCase() === String(author || '').toLowerCase();
      const named = author == null ? hits : hits.filter(m => same(m.author));
      return named.find(m => m.kind !== 'tools') || named[0] || hits[0] || null;
    }

    // ---- running a code block ---------------------------------------------
    // A fenced ```python block in ANY message — the reader's own or a bot's —
    // gets a quiet Run button, and pressing it runs that code on this Mac with
    // this user's privileges. There is no sandbox and the tooltip says so.
    //
    // Nothing executable travels: the click sends an ADDRESS (thread, ts,
    // author, block ordinal) and the companion takes the code out of the stored
    // message itself. The result comes back and is written onto the record, so
    // it survives a refetch, a re-render and a second tab without any state
    // here — the same trick the checklists use.
    const RUN_TIP = 'Runs this code on this Mac as you';
    const isPy = lang => /^(py|python|python3)$/i.test(String(lang || '').trim());
    const STDOUT_FOLD = 30;      // lines of stdout before it folds away
    const runKeyOf = (target, ts, i) => target + '|' + ts + '|' + i;

    // A block's Run button, its spinner while it runs, and whatever the last
    // run of it printed — built as DOM (never an HTML string), like the
    // markdown around it.
    function decorateRuns(scope) {
      if (!scope) return;
      scope.querySelectorAll('.ctext.md').forEach(el => {
        const pres = el.querySelectorAll('pre.md-code[data-block]');
        if (!pres.length) return;
        // An unsent message has no timestamp, so it has no address — and a
        // block cannot be run before the companion has the message it is in.
        const reply = el.closest('.reply[data-ts]');
        const card = el.closest('.card[data-thread], .bubble[data-thread]');
        if (!reply || !card) return;
        const target = card.getAttribute('data-thread');
        const ts = reply.getAttribute('data-ts');
        const author = reply.getAttribute('data-author');
        const msg = findMsg(target, ts, author);
        const runs = (msg && msg.runs) || {};
        pres.forEach(pre => {
          if (pre.nextSibling && pre.nextSibling.classList &&
              pre.nextSibling.classList.contains('runbox')) return;   // already drawn
          const i = pre.getAttribute('data-block');
          const runnable = D.canRun && isPy(pre.getAttribute('data-lang'));
          const result = runs[i];
          const key = runKeyOf(target, ts, i);
          if (!runnable && !result && !D.runErr[key]) return;
          const box = mk('div', 'runbox');
          box.setAttribute('data-block', i);
          box.appendChild(runBar(key, runnable, result));
          if (D.runErr[key]) {
            const e = mk('div', 'runstat bad');
            e.textContent = D.runErr[key];
            box.appendChild(e);
          }
          if (result) box.appendChild(runResult(key, result));
          pre.parentNode.insertBefore(box, pre.nextSibling);
        });
      });
      loadFigures(scope);
      foldCode(scope);
    }

    // ---- a long code block folds -------------------------------------------
    //
    // THE REPORT. A bot's answer with a forty-line script in it is a scroll
    // through somebody else's python to reach the sentence after it. In a
    // 420px margin column that is most of the drawer, and the reader who wanted
    // the ANSWER has to travel through the working to find it.
    //
    // So past CODE_FOLD_MAX lines a block arrives folded: one header line
    // saying what it is and how long it is, the first CODE_PEEK lines faded
    // under it as a reminder of which block this is, and the rest behind a
    // toggle. The reader's choice is remembered per block for the session,
    // exactly like the "▸ more" fold.
    //
    // THE RUN BUTTON MOVES UP INTO THE HEADER, and that is the point of doing
    // it this way round — foldCode runs AFTER decorateRuns, so the bar already
    // exists and can simply be carried. A reader who trusts the block does not
    // have to unfold forty lines to press Run, and whatever the last run
    // printed stays below, visible, folded or not: the OUTPUT is the answer,
    // the code is the working.
    //
    // Nothing about the fences moves: `data-block` is the address run.mjs uses
    // and it is read off the same <pre>, in the same order, wrapped or not.
    const CODE_FOLD_MAX = 12;    // lines before a block folds
    const CODE_PEEK = 3;         // lines of it shown while it is folded

    function setCodeFold(wrap, open) {
      wrap.classList.toggle('open', !!open);
      const btn = wrap.querySelector('.codetoggle');
      if (!btn) return;
      btn.textContent = open ? '▾ hide' : '▸ show';
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }

    function foldCode(scope) {
      if (!scope) return;
      scope.querySelectorAll('pre.md-code[data-block]').forEach(pre => {
        if (pre.parentNode && pre.parentNode.classList
            && pre.parentNode.classList.contains('codefold')) return;   // already done
        const code = pre.querySelector('code');
        const lines = String((code && code.textContent) || '').replace(/\n+$/, '').split('\n');
        if (lines.length <= CODE_FOLD_MAX) return;
        const i = pre.getAttribute('data-block');
        // the same address a Run carries, so the fold and the run agree about
        // which block this is; a message with no timestamp yet (an unsent one)
        // has no address, folds anyway, and simply does not remember
        const reply = pre.closest('.reply[data-ts]');
        const card = pre.closest('.card[data-thread], .bubble[data-thread]');
        const key = (reply && card)
          ? card.getAttribute('data-thread') + '|' + reply.getAttribute('data-ts') + '|' + i
          : '';
        const wrap = mk('div', 'codefold');
        wrap.setAttribute('data-block', i);
        pre.parentNode.insertBefore(wrap, pre);

        const head = mk('div', 'codehead');
        const lang = String(pre.getAttribute('data-lang') || '').trim();
        const what = mk('span', 'clang');
        what.textContent = (lang ? lang + ' · ' : '') + lines.length + ' lines';
        head.appendChild(what);
        const btn = mk('button', 'rebtn codetoggle');
        btn.type = 'button';
        btn.setAttribute('data-act', 'code-fold');
        if (key) btn.setAttribute('data-key', key);
        head.appendChild(btn);
        wrap.appendChild(head);

        const peek = mk('pre', 'codepeek');
        peek.appendChild(mk('code')).textContent = lines.slice(0, CODE_PEEK).join('\n');
        peek.setAttribute('aria-hidden', 'true');
        wrap.appendChild(peek);
        wrap.appendChild(pre);
        // …and whatever decorateRuns already put after the block comes with it:
        // the Run bar rides up into the header, the results stay under the code
        const box = wrap.nextSibling;
        if (box && box.classList && box.classList.contains('runbox')) {
          wrap.appendChild(box);
          const bar = box.querySelector('.runbar');
          if (bar) head.insertBefore(bar, btn);   // the toggle stays last, at the right
        }
        setCodeFold(wrap, !!(key && D.codeOpen[key]));
      });
    }

    function runBar(key, runnable, result) {
      const bar = mk('div', 'runbar');
      const running = D.runState[key] === 'running';
      if (running) {
        const s = mk('span', 'runwait');
        s.appendChild(mk('span', 'spin')).textContent = '◐';
        s.appendChild(document.createTextNode('running…'));
        bar.appendChild(s);
        // cancelling is one kill on the child's process group, so it is cheap
        // and it is offered; the timeout stays the backstop underneath it
        const stop = mk('button', 'runbtn stop');
        stop.type = 'button';
        stop.setAttribute('data-act', 'run-stop');
        stop.title = 'Stop this run';
        stop.textContent = '✕ stop';
        bar.appendChild(stop);
      } else if (runnable) {
        const b = mk('button', 'runbtn');
        b.type = 'button';
        b.setAttribute('data-act', 'run');
        b.title = RUN_TIP;
        b.textContent = result ? '▷ Run again' : '▷ Run';
        bar.appendChild(b);
      }
      // which interpreter answered, and nothing else: how long it took belongs
      // to the status line under the block, where it is read WITH the result
      if (result && !running && result.python) {
        const meta = mk('span', 'runmeta');
        meta.textContent = 'python ' + result.python;
        bar.appendChild(meta);
      }
      return bar;
    }

    // Exit status is shown ONLY when there is something wrong with it: a clean
    // run says what it printed, and says it ran.
    const RUN_BAD = {
      error: r => 'exit ' + r.exit,
      timeout: () => 'timed out',
      cancelled: () => 'stopped',
      failed: () => 'python could not start',
    };

    // ms while a run is a fraction of a second (which most of them are), and
    // seconds once it is worth counting them
    function runDur(ms) {
      const n = Math.max(0, Number(ms) || 0);
      if (n < 1000) return Math.round(n) + ' ms';
      const s = n / 1000;
      return (s < 10 ? s.toFixed(1) : String(Math.round(s))) + ' s';
    }

    function runResult(key, r) {
      const out = mk('div', 'runout');
      const stdoutText = String(r.stdout == null ? '' : r.stdout);
      const stderrText = String(r.stderr == null ? '' : r.stderr);
      const figs = Array.isArray(r.figures) ? r.figures : [];
      // THE INVARIANT: a run that has happened never looks like a run that has
      // not. `doubling_time = log(2)/0.61` exits 0 in 79ms and prints nothing,
      // and for a while that rendered as absolutely nothing — a button you had
      // pressed and a page that had not moved, indistinguishable from a dead
      // control. So every completed run says so in one quiet line, and a run
      // that printed nothing says THAT out loud too.
      const silent = !stdoutText.trim() && !stderrText.trim() && !figs.length;
      const bad = RUN_BAD[r.status];
      const line = mk('div', 'runstat ' + (bad ? 'bad' : 'ok'));
      line.textContent = (bad ? bad(r) : '✓ ran') + ' · ' + runDur(r.ms)
        + (!bad && silent ? ' · no output' : '');
      out.appendChild(line);
      const stdout = stdoutText;
      if (stdout.trim()) {
        // one trailing newline is how printing works, not a 43rd line
        const lines = stdout.replace(/\n$/, '').split('\n');
        const open = !!D.runOpen[key] || lines.length <= STDOUT_FOLD;
        if (!open) {
          const more = mk('button', 'showmore');
          more.type = 'button';
          more.setAttribute('data-act', 'run-more');
          more.setAttribute('aria-expanded', 'false');
          more.textContent = 'Show all ' + lines.length + ' lines';
          out.appendChild(more);
        }
        const pre = mk('pre', 'runstdout');
        pre.textContent = open ? stdout : lines.slice(0, STDOUT_FOLD).join('\n');
        out.appendChild(pre);
      }
      const stderr = stderrText;
      if (stderr.trim()) {
        const pre = mk('pre', 'runstderr');
        pre.textContent = stderr;
        out.appendChild(pre);
      }
      const figures = figs;
      if (figures.length) {
        const wrap = mk('div', 'runfigs');
        figures.forEach((name, n) => {
          const img = mk('img', 'runfig');
          img.alt = 'figure ' + (n + 1);
          img.title = 'Click to enlarge';
          img.setAttribute('data-run', r.run_id || '');
          img.setAttribute('data-fig', name);
          wrap.appendChild(img);
        });
        out.appendChild(wrap);
      }
      return out;
    }

    // A figure is a file on the companion behind an owner-only route, so it
    // cannot simply be an <img src>: the bytes come back through the extension's
    // background worker (which has the credentials) as a data: url, cached here
    // so a re-render never refetches. A page whose own CSP forbids data: images
    // shows the caption instead of the plot — the run is unaffected.
    function loadFigures(scope) {
      scope.querySelectorAll('img.runfig[data-fig]').forEach(img => {
        const run = img.getAttribute('data-run');
        const name = img.getAttribute('data-fig');
        const k = run + '|' + name;
        img.addEventListener('error', () => {
          if (!img.getAttribute('src')) return;
          const note = mk('div', 'runstat');
          note.textContent = img.alt + ' — this page will not display it';
          if (img.parentNode) img.parentNode.replaceChild(note, img);
        });
        if (D.figs[k]) { img.src = D.figs[k]; return; }
        if (D.figLoading[k]) return;
        D.figLoading[k] = true;
        Promise.resolve(cb('onRunFigure')(targetOfEl(img), run, name))
          .then(r => {
            delete D.figLoading[k];
            if (!r || r.ok === false || !r.data_url) return;
            D.figs[k] = r.data_url;
            if (!D.mounted) return;
            D.shadow.querySelectorAll('img.runfig[data-fig="' + cssq(name) + '"][data-run="' + cssq(run) + '"]')
              .forEach(el => { el.src = r.data_url; });
          })
          .catch(() => { delete D.figLoading[k]; });
      });
      loadFiles(scope);
      fillCardSlots(scope);
    }

    // The slots richHtml left in a suggestion card, filled. A formula is
    // typeset by mathNode, exactly as in a message (and keeps its source on
    // failure). A picture is first asked of the page's OWN server — the
    // served site, which is where a Jekyll asset already is — and, when that
    // fails (a Jupyter Book copies pictures to _images/ at build time, and a
    // picture a bot has only just written is not built at all), of the
    // companion, which reads it straight off the source tree
    // (GET /blog-image, owner-only, back through the background worker as a
    // data: url like every other figure here). Neither: the source stays, with
    // one quiet line saying the picture is not reachable yet.
    function fillCardSlots(scope) {
      scope.querySelectorAll('.sgslot.sgmath[data-tex]').forEach(el => {
        const node = mathNode({ tex: el.getAttribute('data-tex'), raw: el.getAttribute('data-raw') || '',
          display: el.getAttribute('data-display') === '1' });
        node.classList.add('sgmath-done');
        el.replaceWith(node);
      });
      scope.querySelectorAll('.sgslot.sgfig[data-src]').forEach(el => {
        const src = el.getAttribute('data-src');
        const img = mk('img', 'sgfig-img');
        img.alt = el.getAttribute('data-alt') || '';
        img.setAttribute('data-src', src);
        const raw = el.getAttribute('data-raw') || src;
        const cap = el.getAttribute('data-cap') || '';
        const k = 'blog|' + src;
        const giveUp = () => {
          if (!img.parentNode) return;
          const c = img.nextElementSibling;
          if (c && c.classList.contains('sgfig-cap')) c.remove();
          const box = mk('span', 'sgfig-miss');
          box.appendChild(document.createTextNode(raw));
          box.appendChild(mk('span', 'sgfig-note')).textContent = 'picture not reachable yet — not built or not served';
          img.parentNode.replaceChild(box, img);
        };
        // a miss is remembered for half a minute, so a render storm does not
        // ask twice a second for a picture the build has not made yet
        const miss = D.sgMiss || (D.sgMiss = {});
        if (miss[k] && Date.now() - miss[k] < 30000) { el.replaceWith(img); giveUp(); return; }
        let tried = false;
        img.addEventListener('error', () => {
          if (tried) { miss[k] = Date.now(); giveUp(); return; }
          tried = true;
          Promise.resolve(cb('onBlogImage')(src)).then(r => {
            if (!r || r.ok === false || !r.data_url) { miss[k] = Date.now(); giveUp(); return; }
            D.figs[k] = r.data_url;
            img.src = r.data_url;
          }).catch(giveUp);
        });
        let served = '';
        try { served = new URL(src, location.href).href; } catch { /* left empty: straight to the companion */ }
        el.replaceWith(img);
        // a MyST figure's caption is words the page will show under it
        if (cap) img.insertAdjacentElement('afterend', mk('span', 'sgfig-cap')).textContent = cap;
        if (D.figs[k]) { tried = true; img.src = D.figs[k]; }
        else if (served && /^https?:/.test(served)) img.src = served;
        else img.dispatchEvent(new Event('error'));
      });
    }

    // …and the same trick for a picture the bots SAVED rather than plotted:
    // `![caption](/files/work/artifacts/tail.svg)`. Same route out (the
    // background worker, which holds the credentials), same cache, same
    // fallback — a page whose own CSP forbids data: images shows the caption
    // instead of the picture, and the file is still there.
    function loadFiles(scope) {
      scope.querySelectorAll('img.filefig-img[data-file]').forEach(img => {
        const rel = img.getAttribute('data-file');
        const k = 'file|' + rel;
        img.addEventListener('error', () => {
          if (!img.getAttribute('src')) return;
          const note = mk('div', 'runstat');
          note.textContent = img.alt + ' — this page will not display it';
          if (img.parentNode) img.parentNode.replaceChild(note, img);
        });
        if (D.figs[k]) { img.src = D.figs[k]; return; }
        if (D.figLoading[k]) return;
        D.figLoading[k] = true;
        Promise.resolve(cb('onFile')(rel))
          .then(r => {
            delete D.figLoading[k];
            if (!r || r.ok === false || !r.data_url) return;
            D.figs[k] = r.data_url;
            if (!D.mounted) return;
            D.shadow.querySelectorAll('img.filefig-img[data-file="' + cssq(rel) + '"]')
              .forEach(el => { el.src = r.data_url; });
          })
          .catch(() => { delete D.figLoading[k]; });
      });
    }
    // The library's messages belong to another url entirely; everything else
    // belongs to the page we are standing on. content.js turns the target into
    // the real address — the drawer only says which conversation it is.
    const targetOfEl = el => {
      const card = el.closest && el.closest('.card[data-thread], .bubble[data-thread]');
      return card ? card.getAttribute('data-thread') : PAGE_TARGET;
    };

    // Where a block's address comes from at click time: the ancestors, exactly
    // as a tick's does. Nothing about a run is held in a data attribute that
    // the record could not answer for.
    function runAddr(el) {
      const box = el.closest('.runbox[data-block]');
      const reply = el.closest('.reply[data-ts]');
      const card = el.closest('.card[data-thread], .bubble[data-thread]');
      if (!box || !reply || !card) return null;
      const index = Number(box.getAttribute('data-block'));
      if (!isFinite(index)) return null;
      const target = card.getAttribute('data-thread');
      const ts = reply.getAttribute('data-ts');
      return { target, ts, author: reply.getAttribute('data-author'), index,
               key: runKeyOf(target, ts, index) };
    }

    async function doRun(btn) {
      const a = runAddr(btn);
      if (!a) return;
      if (D.runState[a.key] === 'running') return;
      D.runState[a.key] = 'running';
      delete D.runErr[a.key];
      render();
      let r;
      try { r = await cb('onRun')(a.target, a.ts, a.author, a.index); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      delete D.runState[a.key];
      if (!r || r.ok === false) D.runErr[a.key] = (r && r.error) || 'could not run that block';
      else if (r.run) {
        const msg = findMsg(a.target, a.ts, a.author);
        if (msg) {
          if (!msg.runs) msg.runs = {};
          msg.runs[String(a.index)] = r.run;
        }
      }
      render();
    }

    async function doRunStop(btn) {
      const a = runAddr(btn);
      if (!a) return;
      try { await cb('onRunCancel')(a.target, a.ts, a.author, a.index); }
      catch { /* the run answers for itself either way */ }
    }

    // ---- the lightbox -------------------------------------------------------
    // A plot drawn to the width of a 420px drawer is a picture of a plot. One
    // click fills the window with it; Esc, or a click anywhere on the scrim,
    // puts it back.
    function openLight(src, alt) {
      if (!D.mounted || !D.el.light || !src) return;
      D.light = src;
      D.el.light.innerHTML = '';
      const img = mk('img');
      img.src = src;
      img.alt = alt || 'figure';
      D.el.light.appendChild(img);
      D.el.light.hidden = false;
      D.el.light.classList.add('on');
    }
    function closeLight() {
      D.light = null;
      if (!D.mounted || !D.el.light) return;
      D.el.light.classList.remove('on');
      D.el.light.hidden = true;
      D.el.light.innerHTML = '';
    }

    // A restored council message is not this companion's to rewrite: its ts is
    // an address into a session file, and /tick would have nothing to edit. It
    // is offered no ✎ and no ✕ for the same reason, so its checkboxes are
    // locked here rather than left to fail at the server.
    function lockRestored(scope) {
      if (!scope) return;
      scope.querySelectorAll('.reply[data-restored] .md-tick').forEach(b => {
        b.disabled = true;
        b.title = READONLY_TIP;
      });
    }

    async function doTick(box) {
      const li = box.closest('li');
      const reply = box.closest('.reply');
      const card = box.closest('.card[data-thread], .bubble[data-thread]');
      // A box in the TASKS CARD is a box in the message the card is showing:
      // the address travels on the card rather than on a rendered reply, and
      // everything after this point is identical — the same POST, the same
      // optimistic flip, the same authoritative body coming back. That is the
      // whole reason the card holds no state of its own.
      const sec = box.closest('.tasks[data-taskfor]');
      const target = sec ? sec.getAttribute('data-taskfor') : (card && card.getAttribute('data-thread'));
      const ts = sec ? sec.getAttribute('data-taskts') : (reply && reply.getAttribute('data-ts'));
      const author = sec ? sec.getAttribute('data-taskauthor')
        : (reply && reply.getAttribute('data-author'));
      const readonly = sec ? sec.classList.contains('ro') : !!(reply && reply.hasAttribute('data-restored'));
      const index = Number(box.getAttribute('data-tick'));
      const checked = !!box.checked;
      if (!target || !ts || !isFinite(index) || readonly) { box.checked = !checked; return; }
      if (li) li.classList.toggle('done', checked);
      box.disabled = true;
      let r;
      try { r = await cb('onTick')(target, ts, index, checked); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        box.checked = !checked;
        box.disabled = false;
        if (li) li.classList.toggle('done', !checked);
        note(target, (r && r.error) || 'could not save that tick', true);   // renders
        return;
      }
      // reconcile from the authoritative body, then let render() rebuild the
      // list from it — the checkbox states come back out of the text, in the
      // transcript and in the tasks card alike
      const msg = findMsg(target, ts, author);
      if (msg && typeof r.text === 'string' && r.text) msg.text = r.text;
      box.disabled = false;
      render();
    }

    // Stopping a turn is the owner's privilege on a shared companion (403), and
    // a stop that did not stop anything must say so — in the thread whose chip
    // was clicked, or in the footbar's case the page chat.
    async function doInterrupt(btn) {
      const card = btn && btn.closest && btn.closest('.card[data-thread], .bubble[data-thread]');
      const target = card ? card.getAttribute('data-thread') : null;
      // the chip says "stopping…" until the turn's own end takes it away; the
      // footbar's stop is for whatever is working on this page
      const stopping = (target ? [target] : turnsIn('working')).filter(t => canTurnMove(D.turns[t], 'stop'));
      for (const t of stopping) moveTurn(t, 'stop');
      render();
      let r;
      try { r = await cb('onInterrupt')(); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (r && r.ok === false) {
        for (const t of stopping) if (canTurnMove(D.turns[t], 'unstop')) moveTurn(t, 'unstop');
        note(target, r.error || 'could not stop that turn', true);
      }
    }

    // Deleting a WHOLE THREAD (`ts` absent) has an heir, sometimes. The reader
    // discussed a passage, struck it through out of that discussion, and is now
    // throwing the discussion away — which is the point of minting the strike
    // separately, and which would otherwise leave the focus pointing at a card
    // that no longer exists and the reader looking at a column with nothing lit
    // in it. The strikeout the thread produced is the natural place to land, and
    // it is found on the RECORD (`from_thread`), so it works after a reload and
    // in another tab, not only in the session that made it.
    async function doDelete(target, ts) {
      const heir = !ts && target
        ? (((D.page && D.page.threads) || []).find(t =>
          t && t.from_thread === target && t.id !== target) || null)
        : null;
      const r = await cb('onDelete')(target, ts || null);
      if (r && r.ok === false) { note(target, r.error || 'delete failed', true); return; }
      // …and it is held, not merely focused: the column just lost a card above
      // it and everything below has moved up, so the promise that has to be kept
      // is that the heir is where the reader can see it.
      if (heir && threadById(heir.id)) holdOn(heir.id);   // render() puts it in view
      render();
    }

    // Resolve / reopen, OPTIMISTICALLY. The record is the authority and the
    // round trip settles it, but the card moves on the click: a reader sweeping
    // a long list must never be waiting on a server to know whether their last
    // click landed, and a list that shrinks a beat late reads as a list that
    // ignored you.
    //
    // The instant digest is written locally too, by the same rule the companion
    // applies (store.threadDigest), so the card that appears under "Resolved"
    // is never blank for the frame before the answer comes back.
    async function doResolve(target, on) {
      const t = threadById(target);
      if (!t || threadReq(target) !== 'none') return;
      const was = threadStatusFields(t);
      const wasSummary = t.summary;
      // Either direction ends "ready for review" — the companion's move does
      // exactly this, and so does the twin setter, or a reopened thread would
      // read "ready" here and "open" everywhere else until the record came back
      setThreadStage(t, on ? 'resolved' : 'open');
      if (on) {
        if (!t.summary) t.summary = localDigest(t);
        // opening the archive on the first resolve is the one time the reader
        // is shown where their thread went; after that it stays as they left it
        D.resolvedCards[target] = false;
      } else {
        // reopening is the undo: the card leaves the archive and rejoins the
        // list it came from, in its page order. `summary` is left where it is —
        // it is still a true account of what the thread said last time, and
        // keeping it is what lets a late summary job land harmlessly.
      }
      setThreadReq(target, 'resolving');
      render();
      let r;
      try { r = await cb('onResolve')(target, !!on); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      setThreadReq(target, 'none');
      if (!r || r.ok === false) {
        // put it back exactly as it was — including a summary we invented
        const now = threadById(target);
        if (now) {
          restoreThreadStatus(now, was);
          if (wasSummary == null) delete now.summary; else now.summary = wasSummary;
        }
        note(target, (r && r.error) || (on ? 'could not resolve that thread' : 'could not reopen that thread'), true);
        return;   // note() renders
      }
      // the companion's own copy of the thread wins over our guess at it
      const fresh = r.thread;
      const mine = threadById(target);
      if (fresh && mine) Object.assign(mine, fresh);
      render();
    }

    // Highlight ⇄ strikethrough, OPTIMISTICALLY, on the same reasoning as
    // resolve: the reader is watching the passage they clicked, and a card that
    // changed a beat after the page did reads as a card that hesitated. The
    // record is the authority and the round trip settles it — a refusal puts
    // both the card and the line on the page back.
    async function doSetMark(target, mark) {
      const t = threadById(target);
      if (!t || threadReq(target) !== 'none') return;
      const want = mark === 'strike';
      const was = t.mark;
      if (want) t.mark = 'strike'; else delete t.mark;
      setThreadReq(target, 'marking');
      render();
      let r;
      try { r = await cb('onSetMark')(target, want ? 'strike' : 'highlight'); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      setThreadReq(target, 'none');
      if (!r || r.ok === false) {
        const now = threadById(target);
        if (now) { if (was) now.mark = was; else delete now.mark; }
        note(target, (r && r.error)
          || (want ? 'could not strike that passage through' : 'could not put that back to a highlight'), true);
        return;   // note() renders
      }
      const fresh = r.thread, mine = threadById(target);
      if (fresh && mine) Object.assign(mine, fresh);
      render();
    }

    // "not done": the reader disagreeing with a bot's claim that a thread is
    // handled. It rejoins the open list — in page order, where it was — and
    // becomes a candidate for the next send-review again, which is the whole
    // reason the button exists rather than leaving the reader to reply "no"
    // and hope. Optimistic on the same reasoning as resolve, and one click,
    // with reply-or-resolve as the two ways back out of it.
    async function doNotDone(target) {
      const t = threadById(target);
      if (!t || threadReq(target) !== 'none') return;
      const was = threadStatusFields(t);
      // "not done" moves a READY thread back to open; on any other it is a no-op
      if (threadStage(t) === 'ready') setThreadStage(t, 'open');
      setThreadReq(target, 'addressing');
      render();
      let r;
      try { r = await cb('onNotDone')(target); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      setThreadReq(target, 'none');
      if (!r || r.ok === false) {
        const now = threadById(target);
        if (now) restoreThreadStatus(now, was);
        note(target, (r && r.error) || 'could not put that thread back', true);
        return;   // note() renders
      }
      const fresh = r.thread, mine = threadById(target);
      if (fresh && mine) Object.assign(mine, fresh);
      render();
    }

    async function doSummarize(target) {
      let r;
      try { r = await cb('onSummarize')(target); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (r && r.ok === false) { note(target, r.error || 'could not ask for a summary', true); return; }
      const t = threadById(target);
      // back to the provisional look until the job drains — otherwise nothing
      // at all happens on screen and the click looks lost
      if (t) delete t.summary_by;
      render();
    }

    const threadById = id => ((D.page && D.page.threads) || []).find(t => t.id === id) || null;

    // The drawer's copy of store.threadDigest, for the optimistic card only.
    // Deliberately the same rule, deliberately not shared code: this runs in a
    // content script that cannot import the companion's modules, and the
    // authoritative digest is always the one that comes back in `thread`.
    function localDigest(t) {
      const said = ((t && t.msgs) || []).filter(m => m && m.kind !== 'tools');
      const tally = said.map(m => {
        const all = String(m.text || '').match(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\[[ xX]\]/gm) || [];
        return all.length ? { done: all.filter(x => /\[[xX]\]$/.test(x)).length, total: all.length } : null;
      }).filter(Boolean).pop();
      const lastBot = [...said].reverse().find(m => isBot(m.author));
      const src = (lastBot || said[said.length - 1] || {}).text;
      const s = String(src || '').replace(/```[\s\S]*?```/g, ' ').replace(/\s+/g, ' ').trim();
      const m = /^(.{20,220}?[.!?])(\s|$)/.exec(s);
      const body = (m ? m[1] : s.slice(0, 220)).trim();
      return [tally ? `Checklist: ${tally.done}/${tally.total} done.` : '', body].filter(Boolean).join(' ') || 'Resolved.';
    }

    // One export feedback path, whichever crystal was clicked: the header's
    // (this page) or a row's in the pages list (that page).
    async function exportFlow(run) {
      setFootNote('busy', 'exporting…');
      const r = await run();
      if (r && r.ok === false) { setFootNote('error', r.error || 'export failed'); return; }
      // a PDF also lands in the vault's reading log, and the toast says so
      const g = r && r.gaps;
      const done = (r && r.logged ? 'exported and logged → ' : 'exported → ') + ((r && r.path) || 'Obsidian')
        // TK gaps in your notes: how many an agent filled, and how many not
        + (g ? ` · ${g.filled} gap${g.filled === 1 ? '' : 's'} filled${g.unfilled ? `, ${g.unfilled} not` : ''}` : '');
      // e.g. a quote_style the config does not name (written as plain)
      if (r && r.warning) setFootNote('warning', done + ' — ' + r.warning);
      else if (g && g.unfilled) setFootNote('warning', done);
      else setFootNote('info', done);
    }
    const doExport = mode => exportFlow(() => cb('onExport')(mode));
    // A row in the pages list exports SILENTLY, in whichever mode was last
    // chosen: those rows are one-click controls in a list, and a popover per
    // row would turn tidying up into a dialogue. The mode is the same setting
    // the chooser writes, and the row's tooltip says which one it will use.
    const doExportPage = url => exportFlow(() => cb('onExportPage')(url, D.exportMode));

    // ---- Publish as blyg ---------------------------------------------------------
    // The owner turns their own comment(s) on this page into a short post on their own site, from the thread's paper-plane.
    // The RUN lives on the companion (blyg-run.mjs): it writes the note, runs the owner's `plan` command, and only after
    // the owner's Publish click runs `apply` and `publish`. This is the dialog for it. It never decides anything about a
    // run: it sends one of a few named operations (onBlygPublish → the worker's 'blyg-publish' message), draws what comes
    // back, and every button is a data-act that only a trusted click reaches (the delegated handler). The view it is in is
    // D.pub.view, one of config.js PUB_VIEWS, changed ONLY by pubGo.
    const PUB_POLL_MS = 2000;
    // the one sentence for a post changed outside the plugin (the companion's blyg-run OUTSIDE_SAY, the same words)
    const OUTSIDE_SAY = 'Your post was changed outside the plugin since it was last published from here. Publishing from here rebuilds the whole post from this page\'s comments, so the changes made outside the plugin would be lost.';
    // who put the dialog up, one named value: `start` (this drawer's own start: with confirm 'never' the dialog stays out of the way
    // while it runs), `plane` (the owner pressed a thread's plane: always shown), `drawer` (a run found when the drawer opened)
    // …and `look` (the owner opened a post the publish queue set aside for their look: the start says so, and the run stops for it)
    const PUB_OPENERS = Object.freeze(['start', 'plane', 'drawer', 'look']);
    // a second confirmation the owner is being asked for, one named value: none, or `forget` (forgetting a run whose earlier step
    // cannot be identified)
    const PUB_ASKS = Object.freeze(['none', 'forget']);
    // …moved ONLY by pubAskMove, which refuses a move PUB_ASK_MOVES does not list (staying where it is is no move)
    const PUB_ASK_MOVES = Object.freeze({ none: Object.freeze(['forget']), forget: Object.freeze(['none']) });
    function pubAskMove(to) {
      if (D.pub.ask === to) return true;
      if (PUB_ASKS.indexOf(to) === -1 || (PUB_ASK_MOVES[D.pub.ask] || []).indexOf(to) === -1) return false;
      D.pub.ask = to;
      return true;
    }
    const PUB_DONE_MODES = Object.freeze(['idle', 'published', 'cancelled', 'abandoned']);
    const pubOwnWords = m => !!m && m.provenance === 'owner-typed' && !m.origin && !m.route && !m.agent && m.kind !== 'tools'
      && !isBot(m.author) && !/@(claude|codex|all)\b/i.test(String(m.text || ''));
    // the first message is the owner's own, addressed to no agent, and it is not a struck passage (the companion decides again)
    function pubThreadOk(t) {
      if (!t || t.mark === 'strike') return false;
      const first = (t.msgs || []).find(m => m && m.kind !== 'tools');
      return !!first && pubOwnWords(first) && !!String(first.text || '').trim();
    }
    const pubPublished = t => !!(t && t.blyg_published && t.blyg_published.at);
    // does a thread hold a passage an agent wrote or the owner pasted from one? (the companion then always shows the post first)
    const AGENT_GAP_MODES = ['filled-by-agent', 'edited-by-reader', 'adopted-by-reader', 'pasted-by-reader'];
    const pubAgentText = t => ((t && t.msgs) || []).some(m => pubOwnWords(m) && (m.gaps || []).some(g => AGENT_GAP_MODES.indexOf(g.mode) !== -1));
    // the owner's earlier comments on this page that "this and the ones above" would add, in page order (with one click publishing,
    // only those typed in this drawer: the companion counts the same way)
    function pubAbove(id, shown) {
      const list = (D.page && D.page.threads) || [];
      const at = list.findIndex(t => t && t.id === id);
      return at < 0 ? [] : list.slice(0, at).filter(t => pubThreadOk(t) && !pubPublished(t)
        && (shown !== 'never' || (((t.msgs || []).find(m => m && m.kind !== 'tools') || {}).channel === 'drawer')));
    }
    const PLANE_SVG = '<svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false"><path d="M14.5 1.5 1.5 7l4.2 1.9L7.6 14.5l2.4-4 4.5-9z" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M5.7 8.9 14.5 1.5" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
    function pubBtn(t) {
      if (!D.owner) return '';
      if (pubPublished(t)) {
        const a = safeHttp(t.blyg_published.address);
        const v = Number(t.blyg_published.version) || 1;
        // ONE TRUE THING PER MOMENT, from the run and the thread's record: the live version is "published · vN"; while a new
        // version of it is on its way the link still goes to the live post but says "vN is live" (the chip says which is coming)
        const words = pubOnWay(t) ? `v${v} is live` : `published · v${v}`;
        return `<span class="pubdone" title="published as a blyg${t.blyg_published.title ? ': ' + esc(t.blyg_published.title) : ''} (version ${v})">${a ? `<a href="${esc(a)}" target="_blank" rel="noopener noreferrer">${esc(words)}</a>` : esc(words)}</span>`
          + `<button class="rebtn thr-pub" data-act="pub-open" data-target="${esc(t.id)}" type="button" title="Publish a new version of this post" aria-label="publish a new version of this post">${PLANE_SVG}</button>`;
      }
      if (!pubThreadOk(t)) return '';
      return `<button class="rebtn thr-pub" data-act="pub-open" data-target="${esc(t.id)}" type="button" title="Publish all of this thread as a blyg: every message of yours in it, as a short post on your site"`
        + ` aria-label="publish all of this thread as a blyg">${PLANE_SVG}</button>`;
    }
    // an address is a link only when it is plainly http(s)
    function safeHttp(u) {
      try { const x = new URL(String(u || '')); return (x.protocol === 'https:' || x.protocol === 'http:') && !x.username && !x.password ? x.href : ''; } catch (_) { return ''; }
    }
    // THE ONE FUNCTION THAT CHANGES THE VIEW. A move the table does not list is refused (and says so), never made.
    function pubGo(next, patch) {
      if (!CFG || !CFG.canPubMove(D.pub.view, next)) return false;
      CFG.pubMove(D.pub.view, next);
      D.pub = Object.assign({}, D.pub, patch || {}, { view: next });
      if (next !== 'problem') pubAskMove('none');
      if (next === 'closed') { pubJoin('none'); pubOutside('none'); pubExtent('whole'); }
      if (next === 'working' || next === 'running') pubPollSoon(); else pubPollStop();
      if (next !== 'confirming') pubPic('none');
      paintPub();
      if (next === 'confirming') pubPicAsk(false);
      return true;
    }
    function pubPollStop() { if (D.pub.poll) { clearTimeout(D.pub.poll); D.pub.poll = 0; } }
    function pubPollSoon() {
      pubPollStop();
      if (typeof setTimeout !== 'function') return;
      D.pub.poll = setTimeout(() => { D.pub.poll = 0; pubRefresh(); }, PUB_POLL_MS);
    }
    // what the companion says the run is now → the view it is shown in (only a move the table allows is made)
    function pubApply(run) {
      if (!run) return;
      const target = CFG.pubViewOf(run.mode, run.confirm);
      D.pub.run = run;
      if (target === D.pub.view) { paintPub(); if (target === 'working' || target === 'running') pubPollSoon(); return; }
      if (!pubGo(target, { run })) { paintPub(); return; }
      // a one-click run this drawer started: published needs no dialog; the thread says so (one line, with the link)
      if (target === 'done' && run.confirm === 'never' && D.pub.opener === 'start') pubGo('closed');
    }
    // with confirm 'never' the dialog stays out of the way while a run THIS drawer started goes through: the thread carries one line
    const pubQuiet = () => D.pub.opener === 'start' && (D.pub.view === 'starting' || D.pub.view === 'working' || D.pub.view === 'running')
      && (D.pub.view === 'starting' ? D.pub.shown : (D.pub.run && D.pub.run.confirm)) === 'never';
    // A run that is under way on the companion (being written, planned, built or published): it goes on in the BACKGROUND, the
    // owner carries on reading; the thread shows a quiet chip and the header a small mark that opens the steps.
    const pubLive = r => !!r && !!r.id && ['working', 'running'].indexOf(CFG.pubViewOf(r.mode, r.confirm)) !== -1;
    // a run under way that has this thread in it (derived from the run as last heard; nothing stored)
    const pubOnWay = t => { const r = D.pub.run; return pubLive(r) && (r.thread_ids || []).indexOf(t.id) !== -1; };
    const PUB_BACKGROUND_SAY = 'Publishing in the background. You\'ll be told when it\'s live.';
    // the dialog steps out of the way once the owner has pressed (the run keeps going on the companion; a notice says how it ended)
    function pubToBackground() {
      if (!pubLive(D.pub.run)) return;
      if (D.pub.view !== 'closed' && !pubGo('closed', { error: '' })) return;
      setFootNote('info', PUB_BACKGROUND_SAY);
      render();
    }
    // the notice's "Show what happened": the drawer opens on the run's own view (asked of the companion afresh)
    async function pubShowRun() {
      if (!D.owner || typeof opts.onBlygPublish !== 'function') return;
      let r = null;
      try { r = await cb('onBlygPublish')('run'); } catch (_) { r = null; }
      if (!r || !r.ok || !r.run || !r.run.id) return;
      D.pub.run = r.run;
      const target = CFG.pubViewOf(r.run.mode, r.run.confirm);
      if (D.pub.view === target) { paintPub(); return; }
      if (D.pub.view !== 'closed') pubGo('closed', { error: '' });
      pubGo(target, { run: r.run, opener: 'plane', error: '' });
    }
    function pubProgress() {
      if (!D.owner || D.pub.view !== 'closed' || !D.pub.run) return;
      pubGo(CFG.pubViewOf(D.pub.run.mode, D.pub.run.confirm), { run: D.pub.run, opener: 'plane', error: '' });
    }
    // the drawer is told a run moved while its dialog is closed: the run is read again for the chip and the mark (no view changes)
    async function pubRefreshQuiet() {
      if (!D.owner || typeof opts.onBlygPublish !== 'function') return;
      let r = null;
      try { r = await cb('onBlygPublish')('run'); } catch (_) { r = null; }
      if (!r || !r.ok) return;
      pubHeard(r);
      if (D.pub.view !== 'closed') return;
      D.pub.run = r.run && r.run.id ? r.run : null;
      render();
    }
    // the queue as the companion last said it (every answer that carries the run carries it)
    function pubHeard(r) { if (r && r.queue && Array.isArray(r.queue.entries)) D.pub.queue = r.queue; }
    const pubElapsed = ms => { const s = Math.max(0, Math.round((ms || 0) / 1000)); return s < 60 ? s + ' s' : Math.floor(s / 60) + ' min ' + (s % 60) + ' s'; };
    // THE ONE LINE on a thread: what a one-click run that has this thread in it is doing now (the owner's words), then the link
    // THE PUBLISH QUEUE as last heard (the companion's blyg-queue view: data, not a mode of the drawer's): this thread's latest post in it
    function pubEntryOf(threadId) {
      const q = D.pub.queue;
      const url = D.page && D.page.url;
      const mine = ((q && q.entries) || []).filter(e => e && e.page_url === url && e.thread_id === threadId);
      return mine.length ? mine[mine.length - 1] : null;
    }
    // what the footbar says when a press is queued
    function pubQueuedSay(e, replaced) {
      const where = D.pub.queue && D.pub.queue.state === 'paused_for_run' ? 'It waits until the post that went wrong is dealt with.'
        : CFG.pubPaused(D.pub.queue) ? 'Your queue is paused: see “Publishing” above your comments.'
        : e.ahead > 0 ? (e.ahead === 1 ? 'One post is ahead of it.' : e.ahead + ' posts are ahead of it.') : 'It goes out next.';
      return (replaced ? 'Replaced your earlier press of this thread: the latest text will go out. ' : 'Queued. ') + where + ' You\'ll be told when it\'s live.';
    }
    // why a look was or was not asked (the run records every reason; blyg-run REVIEW_FACTS), in one quiet line each
    const PUB_REASON_SAY = Object.freeze({
      'agent-text': 'Part of it was written by an AI model: it is published in its marked box.',
      'link-stub': 'It will be shown as a response to the post it links to.',
      further: 'It now includes messages that were held back.',
      'left-out': 'A comment that was in your post is no longer on this page, so it will be left out.',
      outside: 'It replaces changes made to your post outside the plugin.',
      'outside-replaced': 'It replaces changes made to your post outside the plugin. Cancel keeps your post as it is.',
      'drawer-text': 'Another comment of this post was changed since it was published and not pressed again: it goes out as it is in your drawer now.',
      'notes-read': 'An AI passage in it was written from your notes: check what it says before it is published.',
    });
    function pubReasonsHtml(run) {
      const why = Array.isArray(run.reasons) ? run.reasons : [];
      return why.filter(k => PUB_REASON_SAY[k] && !(k === 'left-out' && run.left_out)).map(k => `<p class="pubquiet">${esc(PUB_REASON_SAY[k])}</p>`).join('')
        + (run.review === 'asked' ? '<p class="pubquiet">Shown first, as you asked.</p>' : '');
    }
    // THE "PUBLISHING" LIST: the queue, newest last (posts under way or set aside, and those that ended in the last half hour); a post
    // not yet running has a Cancel (nothing of it was written)
    const PUB_LIST_RECENT_MS = 30 * 60 * 1000;
    function pubQueueHtml() {
      if (!D.owner || !D.pub.queue) return '';
      const now = Date.now();
      const Q = D.pub.queue;
      const rows = (Q.entries || []).filter(e => CFG.PUB_UNDER_WAY.indexOf(e.state) !== -1 || e.state === 'needs_look'
        || ((e.state === 'published' || e.state === 'failed') && now - Date.parse(e.at || 0) < PUB_LIST_RECENT_MS));
      const resumable = CFG.PUB_OWNER_RESUMES.indexOf(Q.state) !== -1;
      const siteWait = Q.state === 'waiting_for_site';
      if (!rows.length && !resumable && !Q.unreadable) return '';
      const here = D.page && D.page.url;
      // a pause the owner lifts: what is wrong, and the one button; a queue file that could not be read: said, with where it was kept
      const pausedHtml = resumable ? `<p class="pubqpaused">${esc((Q.paused && Q.paused.say) || 'Your publish queue stopped.')} Your queued posts are kept.`
        + ` <button class="rebtn pubqresume" data-act="pub-queue-resume" type="button">Try the queue again</button></p>` : '';
      const waitHtml = siteWait ? `<p class="pubqwait">${esc((Q.paused && Q.paused.say) || 'Waiting for another publish on your site.')}</p>` : '';
      const unreadableHtml = Q.unreadable ? `<p class="pubqpaused">${esc(Q.unreadable.say)}</p>` : '';
      return `<div class="pubqueue" role="region" aria-label="Publishing"><div class="pubqhead">Publishing${CFG.pubPaused(Q) ? ' · paused' : ''}</div>${siteWait ? ' · waiting for your site' : ''}${pausedHtml}${waitHtml}${unreadableHtml}`
        + rows.map(e => `<div class="pubqrow" data-state="${esc(e.state)}"><span class="pubqlabel">${esc(e.label || 'a comment')}${e.page_url !== here && e.page_title ? ` <span class="pubqpage">· ${esc(e.page_title)}</span>` : ''}</span>`
          + `<span class="pubqstate">${esc(CFG.pubEntryLine(e, D.pub.queue))}</span>`
          + (CFG.PUB_CANCELLABLE.indexOf(e.state) !== -1 ? `<button class="rebtn pubqcancel" data-act="pub-queue-cancel" data-entry="${esc(e.id)}" type="button" aria-label="cancel this post">Cancel</button>` : '')
          + '</div>').join('') + '</div>';
    }
    // Cancel on a post in the queue: the owner's trusted click (the delegated handler), in a page open in its own tab
    async function pubQueueCancel(entry) {
      if (!D.owner || !entry) return;
      const framed = pubFramed(); if (framed) { setFootNote('error', framed); return; }
      let r = null;
      try { r = await cb('onBlygPublish')('queue-cancel', { entry }); } catch (_) { r = null; }
      if (!r || !r.ok) { setFootNote('error', (r && r.error) || 'The companion did not answer.'); return; }
      pubHeard(r);
      setFootNote('info', 'Cancelled: that post will not be published.');
      render();
    }
    // "Try the queue again": the owner's trusted click (the delegated handler), in a page open in its own tab
    async function pubQueueResume() {
      if (!D.owner) return;
      const framed = pubFramed(); if (framed) { setFootNote('error', framed); return; }
      let r = null;
      try { r = await cb('onBlygPublish')('queue-resume', {}); } catch (_) { r = null; }
      if (!r || !r.ok) { setFootNote('error', (r && r.error) || 'The companion did not answer.'); return; }
      pubHeard(r);
      setFootNote('info', 'Your queue is going again.');
      render();
    }
    // the chip for a post waiting in the queue, set aside, or failed (a running one is told by the run's own line, below)
    function pubQueueLine(t) {
      const e = pubEntryOf(t.id);
      if (!e || ['queued', 'filling', 'needs_look', 'giving_up', 'failed'].indexOf(e.state) === -1) return '';
      // a failure told on a thread that has gone out since (a later post) is old news
      if (e.state === 'failed' && pubPublished(t) && String(t.blyg_published.at) > String(e.at)) return '';
      const cls = e.state === 'failed' || e.state === 'needs_look' ? ' pubwarn' : '';
      const look = e.state === 'needs_look' ? ` <button class="rebtn publookbtn" data-act="pub-open" data-target="${esc(t.id)}" type="button">look at it</button>` : '';
      return `<div class="publine pubchip${cls}" role="status">${esc(CFG.pubEntryLine(e, D.pub.queue))}${look}</div>`;
    }
    function pubLine(t) {
      if (!D.owner) return '';
      const r = D.pub.run;
      if (D.pub.view === 'starting' && D.pub.thread === t.id && D.pub.shown === 'never') return '<div class="publine" role="status">Publishing as a blyg… starting</div>';
      { const q = pubQueueLine(t); if (q) return q; }
      if (!r || (r.thread_ids || []).indexOf(t.id) === -1) return '';
      // any run under way while the dialog is closed: a quiet chip (the header's mark opens the steps)
      if (r.confirm !== 'never') return pubLive(r) && D.pub.view === 'closed' ? `<div class="publine pubchip" role="status">${r.kind === 'edit' ? 'publishing v' + esc(Number(r.version) || 2) + '…' : 'publishing…'}</div>` : '';
      if (r.mode === 'published') {
        if (pubPublished(t) && D.pub.view === 'closed') return '';
        const a = safeHttp((r.published || {}).address);
        return `<div class="publine done" role="status">Live${a ? ': <a href="' + esc(a) + '" target="_blank" rel="noopener noreferrer">' + esc(a) + '</a>' : ''}</div>`;
      }
      const now = CFG.pubStepsOf(r).find(x => x.state === 'now');
      if (now) return `<div class="publine" role="status">Publishing as a blyg… ${esc(now.words.toLowerCase())}${now.elapsed_ms !== undefined ? ' (' + pubElapsed(now.elapsed_ms) + ')' : ''}</div>`;
      return '';
    }
    async function pubRefresh() {
      if (!D.mounted || !D.owner) return;
      if (D.pub.view !== 'working' && D.pub.view !== 'running') return;
      let r = null;
      try { r = await cb('onBlygPublish')('run'); } catch (_) { r = null; }
      if (D.pub.view !== 'working' && D.pub.view !== 'running') return;
      pubHeard(r);
      if (r && r.ok && r.run) pubApply(r.run); else pubPollSoon();
    }
    // a move of the run was announced (owner clients only): look again
    function blygPublishMoved() {
      if (!D.owner || !D.mounted) return D;
      if (D.pub.view === 'working' || D.pub.view === 'running') pubRefresh();
      else if (D.pub.view === 'confirming' && D.pub.pic.state === 'waiting') pubPicAsk(false);
      // (the queue's chips and list follow every move, whatever the dialog shows)
      if (D.pub.view !== 'working' && D.pub.view !== 'running') pubRefreshQuiet();
      return D;
    }
    // opening the drawer: is a run under way that this drawer did not start (a reload, another tab)? Offered, never forced.
    async function askPub() {
      if (!D.owner || !D.mounted || D.pub.view !== 'closed' || typeof opts.onBlygPublish !== 'function') return;
      let r = null;
      try { r = await cb('onBlygPublish')('run'); } catch (_) { r = null; }
      pubHeard(r);
      if (r && r.ok && r.queue && r.queue.entries && r.queue.entries.length) render();
      if (!r || !r.ok || !r.run || D.pub.view !== 'closed') return;
      if (PUB_DONE_MODES.indexOf(r.run.mode) !== -1) return;
      // a run going on in the BACKGROUND is not put in front of the owner: the thread's chip and the header's mark say it (and the
      // notice tells how it ended); only a run that waits for the owner is offered
      if (pubLive(r.run)) { D.pub.run = r.run; render(); return; }
      pubGo('waiting', { run: r.run, opener: 'drawer' });
    }
    // THE PLANE on any thread FIRST asks the companion for its run: a live one is shown as it is (with the post it is for), never the
    // scope choice, so the drawer never "loses" a run (a Close, a reload, another tab). Otherwise THE SETTING IN FORCE is asked every
    // time: the wording shown follows that answer and the start sends it back (`confirm`), so a stale drawer can never promise "you
    // will see it first" when one click publishes. The companion refuses a start whose `confirm` is not the setting in force.
    // WHERE THE COMMENT GOES (D.pub.join, config.js PUB_JOINS): the one function that changes it; staying where it is is no move
    function pubJoin(to) {
      if (D.pub.join === to) return;
      CFG.pubJoinMove(D.pub.join, to);
      D.pub.join = to;
      if (to === 'none') D.pub.earlier = null;
      pubPromptsReset();   // (the post a press would change is another one now)
    }
    // A POST CHANGED OUTSIDE THE PLUGIN (D.pub.outside, config.js PUB_OUTSIDE): the one function that changes it; staying is no move
    function pubOutside(to) {
      if (D.pub.outside === to) return;
      CFG.pubOutsideMove(D.pub.outside, to);
      D.pub.outside = to;
      if (to === 'none') { D.pub.lost = 0; D.pub.file = ''; D.pub.mine = ''; }
    }
    // HOW MUCH OF THE THREAD (D.pub.extent, config.js PUB_EXTENTS): the one function that changes it; staying is no move
    function pubExtent(to, ts) {
      if (D.pub.extent !== to) { CFG.pubExtentMove(D.pub.extent, to); D.pub.extent = to; }
      D.pub.upto = to === 'upto' ? String(ts || '') : '';
    }
    // a message of the owner's own in a thread that may be published: its plane publishes the thread up to and including it
    function pubUptoOk(target, r) {
      if (!D.owner || !r || r.superseded || !pubOwnWords(r) || !String(r.text || '').trim()) return false;
      const t = ((D.page && D.page.threads) || []).find(x => x && x.id === target);
      return !!t && pubThreadOk(t);
    }
    function pubUptoBtn(target, r) {
      if (!pubUptoOk(target, r)) return '';
      return `<button class="rebtn msg-pub" data-act="pub-open-upto" data-target="${esc(target)}" data-ts="${esc(r.ts)}" type="button" title="Publish up to this message. Your messages above it are included. Later ones stay private."`
        + ` aria-label="publish up to this message">${PLANE_SVG}</button>`;
    }
    // the thread has one message of its own (agent turns and tool lines do not count): its plane has nothing to cut
    const pubSingle = t => !!t && (t.msgs || []).filter(m => m && m.kind !== 'tools').length === 1;
    // THE WORDS for the extent in force on a thread, from the one table in config.js (never from a flag)
    const pubWordsFor = (t, extent) => CFG.pubWords(extent || D.pub.extent, pubSingle(t));
    const pubCap = s => s.charAt(0).toUpperCase() + s.slice(1);
    async function pubOpen(id, upto) {
      if (!D.owner) return;
      // a one-click publish this drawer started goes through with its dialog out of the way (pubQuiet) while the view is still
      // working/running: the plane on another thread then steps it into the background (the run goes on, the chip says so) and opens
      // its own dialog, which says the post goes out after it. (Before, this press returned here with nothing said.)
      if (D.pub.view !== 'closed' && pubQuiet()) pubGo('closed', { error: '' });
      if (D.pub.view !== 'closed') { setFootNote('error', 'Another publish dialog is open. Close it, then press Publish again.'); return; }
      const t = ((D.page && D.page.threads) || []).find(x => x && x.id === id);
      if (!t || !pubThreadOk(t)) { setFootNote('error', 'That comment cannot be published as it is: Publish needs your own words in it.'); return; }
      pubJoin('none');
      pubExtent(upto ? 'upto' : 'whole', upto);
      { const framed = pubFramed(); if (framed) { pubGo('problem', { thread: id, error: framed, run: null, opener: 'plane' }); return; } }
      let r = null;
      try { r = await cb('onBlygPublish')('run'); } catch (_) { r = null; }
      if (D.pub.view !== 'closed') return;
      if (!r || !r.ok || (r.confirm !== 'never' && r.confirm !== 'always')) {
        // cannot say what a click would do: nothing is offered
        pubGo('problem', { thread: id, error: (r && r.error) || 'Could not ask the companion what Publish as blyg would do, so nothing is offered. Try again.', run: null, opener: 'plane' });
        return;
      }
      pubHeard(r);
      // a run OF THIS THREAD that waits for the owner (its look, a failure) is shown as it is, so the drawer never loses it; any other
      // run under way, or this thread's own going in the background, does not stop a press: the press is queued behind it
      if (r.run && PUB_DONE_MODES.indexOf(r.run.mode) === -1 && (r.run.thread_ids || []).indexOf(id) !== -1 && !pubLive(r.run)) {
        D.pub.opener = 'plane';
        const target = CFG.pubViewOf(r.run.mode, r.run.confirm);
        if (pubGo(target, { run: r.run, thread: id, error: '', opener: 'plane' })) return;
      }
      // this thread's post was set aside for the owner's look: the dialog says why, and the run will stop for the look
      const parked = pubEntryOf(id);
      const opener = parked && parked.state === 'needs_look' ? 'look' : 'plane';
      // an unpublished comment on a page where another of the owner's comments is already a post: may it be added to that post?
      // (the companion says, and names the post; with no answer the choice is simply not offered)
      // (asked for a published thread too: the companion then says its own post's prompts facts, read from the note)
      let earlier = null;
      { let e = null;
        try { e = await cb('onBlygPublish')('earlier', { thread_id: id }); } catch (_) { e = null; }
        if (D.pub.view !== 'closed') return;
        const facts = x => ({ prompts: PROMPT_CHOICES.indexOf(x && x.prompts) !== -1 ? x.prompts : 'locked', agent_text: !!(x && x.agent_text === true) });
        D.pub.own = e && e.ok && e.own && typeof e.own === 'object' ? facts(e.own) : null;
        if (!pubPublished(t) && e && e.ok && e.earlier && typeof e.earlier === 'object') {
          earlier = { title: String(e.earlier.title || ''), version: Number(e.earlier.version) || 1, post: String(e.earlier.post || ''), pending: e.earlier.pending === true, ...facts(e.earlier) };
        } }
      if (earlier) { pubJoin('add'); D.pub.earlier = earlier; }
      // (a run going on in the background stays known: its chip and the header's mark keep saying it)
      if (!pubGo('choosing', { thread: id, scope: '', error: '', run: r.run && r.run.id ? r.run : null, shown: r.confirm, opener, edit: pubPublished(t) })) pubJoin('none');
      pubPromptsReset();
      paintPub();
    }
    // CLICKJACKING. A page can cover the drawer with something it controls (a top-layer <dialog> or popover with `pointer-events:none`, an
    // opaque/filtered/clipped host, a frame) so that a TRUSTED click lands on a drawer button it has disguised. Before anything that
    // publishes or carries on, ALL of these must hold; any failure shows the same sentence and nothing is sent:
    //   1. where the browser has IntersectionObserver v2 (`trackVisibility`), the button was reported VISIBLE (isVisible) at the click:
    //      the browser's own answer to "is something covering, filtering or transforming this?"; where it has not, 2-5 are what is left;
    //   2. the host's computed style chain has no opacity < 1, filter, clip-path or visibility:hidden, and the host itself no transform
    //      or pointer-events:none (a page's rule on the host element reaches it from outside the closed root);
    //   3. the drawer's panel and the clicked button are on screen (a box that intersects the viewport);
    //   4. no top-layer element (:modal, :popover-open) whose box intersects the drawer's box, and no fullscreen element that does not
    //      contain the drawer (a top-layer element elsewhere on the page is none of our business);
    //   5. the element at the click's own point is the drawer's host.
    const PUB_OVERLAY_SAY = 'The page has something laid over the drawer. Close the page\'s overlay and try again.';
    const ioV2 = () => typeof IntersectionObserver === 'function' && typeof IntersectionObserverEntry === 'function' && 'isVisible' in IntersectionObserverEntry.prototype;
    const PUB_SEEN = typeof WeakSet === 'function' ? new WeakSet() : null;   // buttons IntersectionObserver v2 last reported visible
    let pubIO = null;
    function pubWatchButtons() {
      if (!ioV2() || !D.el || !D.el.pubdlg) return;
      try {
        if (!pubIO) {
          pubIO = new IntersectionObserver(entries => { for (const en of entries) { if (en.isVisible && en.intersectionRatio >= 0.99) PUB_SEEN.add(en.target); else PUB_SEEN.delete(en.target); } },
            { threshold: [0, 0.99, 1], trackVisibility: true, delay: 100 });
        }
        D.el.pubdlg.querySelectorAll('.pbtn').forEach(b => pubIO.observe(b));
      } catch (_) { pubIO = null; }
    }
    const boxesMeet = (a, b) => !!a && !!b && a.width > 0 && a.height > 0 && b.width > 0 && b.height > 0 && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    // THE HOST'S PINNED GEOMETRY (drawer create: position fixed, inset 0). A page that moves the host (top/left/right/bottom/inset,
    // position) can slide the drawer under its own content or off its place: refused like an overlay.
    const HOST_PIN = Object.freeze({ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0 });
    const hostMoved = cs => cs.position !== HOST_PIN.position
      || ['top', 'left', 'right', 'bottom'].some(k => !(parseFloat(cs[k]) === HOST_PIN[k]))
      || (cs.inset && !/^0(px)?(\s+0(px)?){0,3}$/.test(String(cs.inset).trim()));
    // FAILS CLOSED: any exception while looking is a refusal (a page that makes the check throw must not get a free click)
    function pubOverlay(e, btn) {
      try {
        if (typeof document === 'undefined' || !D.host) return '';
        // 1. the browser's own visibility answer (IntersectionObserver v2), where there is one
        if (ioV2() && PUB_SEEN && btn && pubIO && !PUB_SEEN.has(btn)) return PUB_OVERLAY_SAY;
        // 2. the host's style chain
        for (let el = D.host; el && el.nodeType === 1; el = el.parentElement) {
          const cs = getComputedStyle(el);
          if (!cs) continue;
          if (parseFloat(cs.opacity) < 1 || (cs.filter && cs.filter !== 'none') || (cs.clipPath && cs.clipPath !== 'none') || cs.visibility === 'hidden') return PUB_OVERLAY_SAY;
          if (el === D.host && cs.transform && cs.transform !== 'none') return PUB_OVERLAY_SAY;
          if (el === D.host && hostMoved(cs)) return PUB_OVERLAY_SAY;
        }
        // 3. on screen
        const panel = D.el && (D.el.pubdlg && !D.el.pubdlg.hidden ? D.el.pubdlg : D.el.panel);
        const view = { left: 0, top: 0, right: window.innerWidth || 1e6, bottom: window.innerHeight || 1e6, width: window.innerWidth || 1e6, height: window.innerHeight || 1e6 };
        const pr = panel && panel.getBoundingClientRect ? panel.getBoundingClientRect() : null;
        if (pr && pr.width > 0 && !boxesMeet(pr, view)) return PUB_OVERLAY_SAY;
        if (btn && btn.getBoundingClientRect) { const br = btn.getBoundingClientRect(); if (br.width > 0 && !boxesMeet(br, view)) return PUB_OVERLAY_SAY; }
        // 4. top layer that is over the drawer
        for (const sel of [':modal', ':popover-open']) {
          let hits = [];
          try { hits = Array.from(document.querySelectorAll(sel)); } catch (_) { hits = []; }
          for (const hit of hits) {
            const hr = hit && hit.getBoundingClientRect ? hit.getBoundingClientRect() : null;
            if (!pr || pr.width === 0 || !hr || boxesMeet(hr, pr)) return PUB_OVERLAY_SAY;   // (a drawer box that cannot be measured is not proof of no overlap)
          }
        }
        const fs = document.fullscreenElement;
        if (fs && !(fs.contains && fs.contains(D.host))) return PUB_OVERLAY_SAY;
        // 5. what is at the click's point
        if (typeof document.elementsFromPoint === 'function' && e && typeof e.clientX === 'number') {
          const at = document.elementsFromPoint(e.clientX, e.clientY);
          if (Array.isArray(at) && at.length && at[0] !== D.host) return PUB_OVERLAY_SAY;
        }
      } catch (_) { return PUB_OVERLAY_SAY; }
      return '';
    }
    // THE DIALOG'S BUTTONS' READINESS, one named mode in one field (D.pub.arm.state), moved only by pubArm:
    //   settling  the buttons were just drawn, or they moved or changed size (the card grew as text or the picture arrived, the window
    //             resized, a scroll that moved them): a click that would start or carry on a publish does not count yet
    // A change of the box is noticed WHEN it happens (a ResizeObserver on the card, and the window's scroll and resize, which count only
    // when the box really changed), so the PUB_ARM_MS runs from the change, not from a click that finds it; the click-time comparison
    // stays as the last check.
    //   ready     the dialog has been on screen, unobstructed and in the same place for PUB_ARM_MS: such a click counts
    // (A page that slides a button under the pointer at the last moment, or shows it for a blink, gets nothing.)
    const PUB_ARM_MS = 500;
    const PUB_ARM_STATES = Object.freeze(['settling', 'ready']);
    const PUB_ARM_MOVES = Object.freeze({ settling: Object.freeze(['settling', 'ready']), ready: Object.freeze(['settling']) });
    const PUB_ARM_SAY = 'The buttons have only just appeared or moved. Wait a moment, then press again.';
    // the box that matters is where the card and its buttons are (the dialog itself is a fixed backdrop the size of the window)
    const rectKey = el => { const r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null; return r ? [r.left, r.top, r.width, r.height].map(n => Math.round(n)).join(',') : ''; };
    const pubDlgBox = () => {
      const el = D.el && D.el.pubdlg;
      if (!el || el.hidden) return '';
      const card = el.querySelector ? el.querySelector('.pubcard') : null;
      return [rectKey(el), rectKey(card), ...(el.querySelectorAll ? [...el.querySelectorAll('.pbtn')].map(rectKey) : [])].join('|');
    };
    // the box changed since readiness was last judged: settle again (from now)
    function pubArmMoved() {
      if (!D.pub || D.pub.view === 'closed' || !D.pub.arm) return;
      if (D.pub.arm.box !== pubDlgBox()) pubArm('settling');
    }
    let pubCardRO = null;
    function pubWatchCard() {
      const card = D.el && D.el.pubdlg && D.el.pubdlg.querySelector ? D.el.pubdlg.querySelector('.pubcard') : null;
      try {
        if (pubCardRO) pubCardRO.disconnect();
        pubCardRO = null;
        if (card && typeof ResizeObserver === 'function') { pubCardRO = new ResizeObserver(() => pubArmMoved()); pubCardRO.observe(card); }
      } catch (_) { /* no ResizeObserver: the click-time comparison still holds */ }
    }
    let pubArmTimer = null;
    function pubArm(to) {
      if (PUB_ARM_STATES.indexOf(to) === -1) throw new Error('publish buttons: no such readiness ' + to);
      const from = D.pub.arm ? D.pub.arm.state : 'settling';
      if (D.pub.arm && PUB_ARM_MOVES[from].indexOf(to) === -1) throw new Error('publish buttons: cannot go from ' + from + ' to ' + to);
      D.pub.arm = { state: to, since: Date.now(), box: pubDlgBox() };
      // (checked a little after the threshold: a timer may fire a millisecond early by Date.now(), which would settle again for nothing)
      if (to === 'settling') { clearTimeout(pubArmTimer); pubArmTimer = setTimeout(pubArmCheck, PUB_ARM_MS + 40); }
    }
    function pubArmCheck() {
      const a = D.pub.arm;
      if (!a || a.state !== 'settling') return;
      // still the same place, long enough, and nothing over it (pubOverlay without a click: the style chain, on screen, the top layer)
      if (Date.now() - a.since >= PUB_ARM_MS && a.box === pubDlgBox() && !pubOverlay(null, null)) pubArm('ready');
      else pubArm('settling');
    }
    // → '' when a click that starts or carries on a publish may count, else the sentence to show
    // NOT IN THE TOP WINDOW: the drawer can be inside a frame another page made (the extension's own PDF viewer is a page any site
    // may frame). There a click is the framing page's to stage, so nothing that starts, carries on or ends a publish is done.
    const PUB_FRAMED_SAY = 'Publishing works only from the drawer of a page open in its own tab, not inside another page. Open the page in a tab of its own, then publish.';
    function pubFramed() {
      try { return typeof window !== 'undefined' && window.top !== window ? PUB_FRAMED_SAY : ''; } catch (_) { return PUB_FRAMED_SAY; }
    }
    function pubArmRefusal() {
      const a = D.pub.arm;
      if (!a || a.state !== 'ready') return PUB_ARM_SAY;
      if (a.box !== pubDlgBox()) { pubArm('settling'); return PUB_ARM_SAY; }
      return '';
    }
    if (typeof window !== 'undefined' && window.addEventListener) {
      // (a scroll of the page behind, inertial or not, that does not move the buttons changes nothing)
      for (const ev of ['scroll', 'resize']) window.addEventListener(ev, () => pubArmMoved(), { passive: true, capture: true });
    }
    // EVERY EXIT SAYS SOMETHING: in the dialog while it is showing the choice, else in the footbar. `join`: the button's own answer to
    // "where does it go" ('add' | 'new'), applied only once the press counts; '' keeps what the dialog already has.
    const PUB_START_STUCK = 'That press could not start a publish. Close the dialog, open Publish again and choose once more.';
    function pubStartSays(sentence) {
      if (D.pub.view === 'choosing') { D.pub.error = sentence; paintPub(); } else setFootNote('error', sentence);
    }
    async function pubStart(scope, e, join) {
      if (!D.owner) { pubStartSays(PUB_START_STUCK); return; }
      if (D.pub.view !== 'choosing' || ['one', 'above'].indexOf(scope) === -1 || (join && ['add', 'new'].indexOf(join) === -1)
        || (join === 'add' && !D.pub.earlier) || (join && D.pub.join === 'none')) { pubStartSays(PUB_START_STUCK); return; }
      { const framed = pubFramed(); if (framed) { D.pub.error = framed; paintPub(); return; } }
      const early = pubArmRefusal();
      if (early) { D.pub.error = early; paintPub(); return; }
      const over = pubOverlay(e, e && e.target && e.target.closest ? e.target.closest('[data-act]') : null);
      if (over) { pubGo('problem', { error: over, run: null }); return; }
      D.pub.error = '';
      const thread = D.pub.thread;
      // the button pressed is the answer: set through the one setter (a tick on "show my prompts" is kept, any other box starts from the
      // choice's own default)
      if (join && D.pub.join !== join) { pubJoin(join); if (D.pub.prompts !== 'shown') pubPromptsReset(); }
      const joined = D.pub.join === 'none' ? '' : D.pub.join;
      // adding: the post the dialog named, so the companion adds to that one or to none
      const shownPost = joined === 'add' && D.pub.earlier ? { post: D.pub.earlier.post, post_version: String(D.pub.earlier.version) } : {};
      const replacing = D.pub.outside === 'replacing';
      const adopting = D.pub.outside === 'adopting';
      const looking = D.pub.opener === 'look';
      // (read while the box is still the choosing one: the owner saw it, ticked or not, or saw no box at all)
      const promptsNow = pubPromptsOffered() ? D.pub.prompts : '';
      if (!pubGo('starting', { scope, opener: 'start' })) { pubStartSays(PUB_START_STUCK); return; }
      let r = null;
      const cut = D.pub.extent === 'upto' && D.pub.upto ? { extent: 'upto', upto: D.pub.upto } : {};
      try { r = await cb('onBlygPublish')('start', { thread_id: thread, scope, confirm: D.pub.shown, ...(joined ? { join: joined } : {}), ...shownPost, ...(replacing ? { outside: 'replace' } : adopting ? { outside: 'adopt' } : {}), ...cut, ...(looking ? { look: 'yes' } : {}), prompts: promptsNow }); } catch (_) { r = null; }
      pubHeard(r);
      // ACCEPTED INTO THE QUEUE: the dialog steps out of the way at once; the thread's chip says its place
      if (r && r.ok && r.queued) {
        pubOutside('none');
        pubGo('closed', { error: '' });
        const e = r.queued;
        setFootNote('info', pubQueuedSay(r.queued, r.replaced));
        render();
        return;
      }
      // the post was changed outside the plugin: back to the choice, which now asks (nothing was written)
      if (r && !r.ok && r.outside && !replacing && !adopting) {
        pubOutside('asking');
        D.pub.lost = Math.max(0, Number(r.outside.lost) | 0);
        D.pub.file = typeof r.outside.file === 'string' ? r.outside.file : '';
        D.pub.mine = typeof r.outside.mine === 'string' ? r.outside.mine : '';
        if (pubGo('choosing', { error: '' })) return;
      }
      pubOutside('none');
      if (!r || !r.ok || !r.run) { pubGo('problem', { error: (r && r.error) || 'The publish did not start.', run: null }); return; }
      pubApply(r.run);
      if (D.pub.shown === 'never') setFootNote('info', PUB_BACKGROUND_SAY);
    }
    // THE BUTTONS THAT ACT ON THE RUN, each carrying the run's own id and token. The three that start something (confirm, retry,
    // continue) first ARM: from this trusted click, the worker opens a one-use offer for exactly this act, which the act spends. One
    // offer per owner action, so the next click always works (after a retry, a continue, a reload), and no click acts twice.
    async function pubAct(op, e, how) {
      const run = D.pub.run;
      if (!D.owner || !run || !run.id) return;
      { const framed = pubFramed(); if (framed) { D.pub.error = framed; paintPub(); return; } }
      const starts = op === 'confirm' || op === 'retry' || op === 'continue';
      if (starts) {
        const early = pubArmRefusal();
        if (early) { D.pub.error = early; paintPub(); return; }
        const over = pubOverlay(e, e && e.target && e.target.closest ? e.target.closest('[data-act]') : null); if (over) { D.pub.error = over; paintPub(); return; }
      }
      const can = run.can || [];
      const stop = how === 'stop';
      const may = { confirm: 'confirm', cancel: 'cancel', retry: 'retry', abandon: stop ? 'stop-and-abandon' : 'abandon', forget: 'forget', continue: stop ? 'stop-and-continue' : 'continue' }[op];
      if (!may || can.indexOf(may) === -1) return;
      // forgetting a run whose earlier step cannot be identified asks twice
      if (op === 'forget' && run.earlier_step === 'unknown' && D.pub.ask !== 'forget') { pubAskMove('forget'); paintPub(); return; }
      const sure = op === 'forget' && D.pub.ask === 'forget';
      pubAskMove('none');
      // the view changes first for the one that publishes, so a second click finds nothing to press
      if (starts && D.pub.view !== 'running' && !pubGo('running')) return;
      if (starts) {
        const armed = await cb('onBlygPublish')('arm', { act: op }).catch(() => null);
        if (!armed || !armed.ok || !armed.run || armed.run.id !== run.id) {
          const said = (armed && armed.error) || 'Could not reach the companion.';
          if (!pubGo('problem', { error: said, run: (armed && armed.run) || run })) { D.pub.error = said; paintPub(); }
          return;
        }
      }
      const body = { run: run.id, token: run.token };
      if (stop) body.stop = 'yes';
      if (sure) body.sure = 'yes';
      let r = null;
      try { r = await cb('onBlygPublish')(op, body); } catch (_) { r = null; }
      if (r && !r.ok && r.run && r.run.id === run.id) {
        // refused, but with the run as it now is (the site's abandon failed; the earlier step is still running): show it, with the reason
        D.pub.run = r.run;
        const target = CFG.pubViewOf(r.run.mode, r.run.confirm);
        if (target !== D.pub.view) pubGo(target, { run: r.run });
        D.pub.error = r.error || ''; paintPub();
        return;
      }
      if (!r || !r.ok || !r.run) {
        const said = (r && r.error) || 'The companion did not answer.';
        if (!pubGo('problem', { error: said })) { D.pub.error = said; paintPub(); }
        return;
      }
      D.pub.error = '';
      pubApply(r.run);
      if (starts) pubToBackground();
    }
    function pubReview() {
      if (D.pub.view !== 'waiting' || !D.owner || !D.pub.run) return;
      const target = CFG.pubViewOf(D.pub.run.mode, D.pub.run.confirm);
      pubGo(target, { opener: 'plane' });
    }
    // Close: the dialog goes away; nothing the owner needs to act is thrown away (the run is asked again on the next opening)
    function pubClose() { pubGo('closed', { error: '' }); }

    // ---- the picture of the draft (the companion renders it; the drawer shows pixels) ----------------------------------------
    // ONE field, D.pub.pic.state (config.js PUB_PIC_STATES), changed only by pubPic. While `waiting` the drawer asks again a few
    // times (PUB_PIC_TRIES); the timer is a fact about when to ask, never a stand-in for the state.
    function pubPic(to, patch) {
      const p = D.pub.pic || { state: 'none' };
      if (p.state === to && to === 'none') return;
      CFG.pubPicMove(p.state, to);
      if (p.timer) { clearTimeout(p.timer); }
      D.pub.pic = Object.assign({ image: '', tries: 0 }, p, patch || {}, { state: to, timer: 0 });
      if (to === 'none') D.pub.pic.image = '';
    }
    const pubTheme = () => { const t = D.host && D.host.getAttribute('data-theme'); if (t === 'dark' || t === 'light') return t;
      try { return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'; } catch (_) { return 'light'; } };
    async function pubPicAsk(fresh) {
      const run = D.pub.run;
      if (!run || !run.id || D.pub.view !== 'confirming' || typeof opts.onBlygPublish !== 'function') return;
      let r = null;
      try { r = await cb('onBlygPublish')('preview', { run: run.id, token: run.token, theme: pubTheme(), fresh: fresh ? 'yes' : '' }); } catch (_) { r = null; }
      if (D.pub.view !== 'confirming' || !D.pub.run || D.pub.run.id !== run.id) return;
      const p = D.pub.pic;
      // the companion could not be asked: no picture is offered (or, while one was being made, it is not available)
      const state = r && r.ok ? r.state : (p.state === 'none' ? 'off' : 'unavailable');
      if (state === 'off') { if (p.state !== 'none') pubPic('none'); paintPub(); return; }
      if (state === 'ready') {
        let img = null;
        try { img = await cb('onBlygPublish')('preview-image', { run: run.id, token: run.token, theme: pubTheme() }); } catch (_) { img = null; }
        if (D.pub.view !== 'confirming') return;
        const ok = img && img.ok && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(String(img.image || ''));
        pubPic(ok ? 'ready' : 'unavailable', { image: ok ? img.image : '' });
        paintPub();
        return;
      }
      if (state === 'waiting') {
        const tries = (p.state === 'waiting' ? p.tries : 0) + 1;
        if (tries > CFG.PUB_PIC_TRIES.times) { pubPic('unavailable'); paintPub(); return; }
        pubPic('waiting', { tries });
        if (typeof setTimeout === 'function') D.pub.pic.timer = setTimeout(() => { if (D.pub.pic.state === 'waiting') pubPicAsk(false); }, CFG.PUB_PIC_TRIES.apartMs);
        paintPub();
        return;
      }
      pubPic('unavailable'); paintPub();
    }

    // ---- what the dialog says (THE WORDS ARE config.js's ONE TABLE: pubStepsOf, pubFailureOf, pubPaceWords) ------------------------
    function pubStepsHtml(run) {
      const list = CFG.pubStepsOf(run);
      if (!list.length) return '';
      const pace = CFG.pubPaceWords(run);
      return '<ol class="pubsteps">' + list.map(x => `<li class="${x.state}"><span class="pubtick" aria-hidden="true">${x.state === 'done' ? '✓' : x.state === 'failed' ? '✕' : x.state === 'now' ? '•' : ''}</span>`
        + `<span class="pubword">${esc(x.words)}</span>${x.state === 'now' ? `<span class="pubnow">now${x.elapsed_ms !== undefined ? ' · ' + pubElapsed(x.elapsed_ms) : ''}</span>` : ''}`
        + (x.key === 'apply' && x.state === 'now' && pace ? `<span class="pubpace">${esc(pace)}</span>` : '')
        + '</li>').join('') + '</ol>';
    }
    // the note as it will read: words, quoted passages, and each agent's passage in a box with its label (never as HTML)
    function pubReadingHtml(run) {
      const parts = (run && run.reading) || [];
      if (!parts.length) return '';
      return '<div class="pubread">' + parts.map(p => p.kind === 'agent'
        ? `<div class="pubagent" data-by="${esc(p.by === 'ai-and-author' ? 'ai-and-author' : 'ai')}">${boxMarksHtml(p.by)}<div class="pubagenttext">${esc(p.text)}</div></div>`
        : p.kind === 'quote' ? `<blockquote class="pubquote">${esc(p.text)}</blockquote>` : `<p class="pubwords">${esc(p.text)}</p>`).join('') + '</div>';
    }
    function pubPicHtml(run) {
      const p = D.pub.pic || { state: 'none' };
      if (p.state === 'none') return '';
      const link = safeHttp(run.preview_url);
      const open = link ? `<a class="pubpicopen" href="${esc(link)}" target="_blank" rel="noopener noreferrer">open full size</a>` : '';
      const refresh = '<button class="rebtn pubpicrefresh" type="button" data-act="pub-pic-refresh">refresh</button>';
      const inner = p.state === 'ready' && p.image ? `<img class="pubpicimg" alt="How your post will look on your site" src="${esc(p.image)}">`
        : p.state === 'waiting' ? '<p class="pubpicwait">Making the picture… it can take a few seconds to appear.</p>'
        : '<p class="pubpicwait">Preview not available.</p>';
      return `<figure class="pubpic" data-state="${esc(p.state)}"><div class="pubpicbox">${inner}</div><figcaption>how it will look ${open}${refresh}</figcaption></figure>`;
    }
    const pubDetailsHtml = run => (run && run.log && run.log.id ? `<details class="pubdetails"><summary>Details for troubleshooting</summary><p>Run <code>${esc(run.log.id)}</code>${run.log.path ? `<br>Log: <code>${esc(run.log.path)}</code>` : ''}</p></details>` : '');
    // a new version that leaves out comments whose threads are gone from the page: said plainly (the run always stops for this look)
    const pubLeftOutHtml = run => { const n = Math.max(0, Math.floor(Number(run && run.left_out) || 0)); return n ? `<p class="puberr">${n === 1 ? 'A comment that was in your post is' : n + ' comments that were in your post are'} no longer on this page, so ${n === 1 ? 'it' : 'they'} will be left out of this version.</p>` : ''; };
    const pubFor = run => (run && run.title ? `<p class="pubfor">For “${esc(run.title)}”${run.kind === 'edit' ? ' · version ' + esc(run.version) : ''}</p>` : '');
    function pubBody() {
      const P = D.pub;
      const run = P.run || {};
      const closeBtn = '<button class="pbtn" type="button" data-act="pub-close">Close</button>';
      const err = P.error ? `<p class="puberr">${esc(P.error)}</p>` : '';
      switch (P.view) {
        case 'choosing': {
          const t = ((D.page && D.page.threads) || []).find(x => x && x.id === P.thread);
          const first = t ? String(((t.msgs || []).find(m => m && m.kind !== 'tools') || {}).text || '').replace(/\s+/g, ' ').trim().slice(0, 140) : '';
          // a look comes first with confirm 'always', or when the owner opened a post the queue set aside for their look (an agent's
          // passage no longer forces one with one click: blyg-run LOOK_FORCED)
          const look = P.shown !== 'never' || P.opener === 'look';
          const parked = P.opener === 'look' ? pubEntryOf(P.thread) : null;
          const lookSay = parked ? `<p class="publook">This post was set aside for your look. ${esc(CFG.PUB_LOOK_WHY[parked.why] || '')}</p>` : '';
          const ahead = CFG.pubUnderWay(D.pub.queue);
          // with "you will see it first", a post pressed while another is going out waits, and is shown to the owner when its turn comes:
          // the queue cannot carry on by itself past it. Said plainly, with the way to switch to one click (the CLI, on the machine)
          const queueSay = ahead && !parked ? `<p class="pubquiet">${ahead === 1 ? 'One post is' : esc(String(ahead)) + ' posts are'} on the way out already: this one goes after ${ahead === 1 ? 'it' : 'them'}. ${P.shown === 'never' ? 'You can carry on reading.'
            : 'Because you see each post before it is published, it will wait for your look when its turn comes, and the posts after it wait too. To let posts go out by themselves, switch to one click on the companion’s machine: set "confirm": "never" (with a "plan_guard") using botference blyg-home set.'}</p>` : '';
          // the post was changed outside the plugin since it was last published from here: asked, always (whatever the setting)
          if (P.outside === 'asking' || P.outside === 'replacing' || P.outside === 'adopting') {
            const lost = Number(P.lost) || 0;
            return `<h2>Your post was changed elsewhere</h2><p class="pubq">${esc(first)}</p>${err}
              <p>${esc(OUTSIDE_SAY)}</p><p>Selected scope: ${P.scope === 'above' ? 'all threads through this one, plus the existing published threads' : 'this thread and the existing published threads'}. Saved tags are retained. You will review the rebuilt post before publishing.</p>
              ${lost ? `<p class="pubquiet">${lost === 1 ? 'One line' : esc(String(lost)) + ' lines'} of the post as it is now would not be kept.</p>` : ''}
              ${P.file ? `<p class="pubq">The note says</p><pre class="pubboth">${esc(P.file)}</pre>` : ''}${P.mine ? `<p class="pubq">This comment says</p><pre class="pubboth">${esc(P.mine)}</pre>` : ''}
              <div class="pubbtns"><button class="pbtn primary" type="button" data-act="pub-outside-keep">Keep the post as it is</button>`
              + (P.file ? `<button class="pbtn" type="button" data-act="pub-outside-adopt">Use the note's words</button>` : '')
              + `<button class="pbtn" type="button" data-act="pub-outside-replace">Rebuild from selected comments</button>${closeBtn}</div>`;
          }
          const words = pubWordsFor(t);
          const uptoSay = words.line ? `<p class="pubupto">${esc(words.line)}</p>` : '';
          if (P.edit && t) {
            const v = (Number(t.blyg_published.version) || 1) + 1;
            return `<h2>Publish a new version</h2><p class="pubq">${esc(first)}</p>${err}${lookSay}${queueSay}${uptoSay}
              <p>${look ? `This makes version ${v} of your post. Nothing is published yet: first you will see it.` : `This publishes version ${v} of your post now.`}</p>
              ${pubPromptsHtml()}<div class="pubbtns"><button class="pbtn primary" type="button" data-act="pub-scope" data-scope="one">${look ? 'Prepare version ' + v : 'Publish version ' + v}</button>${closeBtn}</div>`;
          }
          // AN EARLIER POST FROM THIS PAGE (or the page's first post, still being published now): every button is an action that starts
          // something, in ONE row, primary first and Close last; no radio. The button carries where it goes (data-join) and how much (data-scope).
          const n = pubAbove(P.thread, P.shown).length;
          const aboveWords = n === 1 ? '1 thread above' : n + ' threads above';
          const btn = (cls, scope, join, text) => `<button class="pbtn${cls}" type="button" data-act="pub-scope" data-scope="${scope}" data-join="${join}">${esc(text)}</button>`;
          if (P.join !== 'none' && P.earlier) {
            const v = (Number(P.earlier.version) || 1) + 1;
            const named = P.earlier.title ? `“${P.earlier.title}”` : 'your earlier post';
            const pend = !!P.earlier.pending;
            const cap = P.earlier.title ? `“${P.earlier.title.length > 40 ? P.earlier.title.slice(0, 39) + '…' : P.earlier.title}”` : 'your earlier post';
            const sentence = (pend ? `${named} is being published now: adding to it waits until it is out, then goes in as version ${v}. ` : `Adding to ${named} makes version ${v}. `)
              + 'Your other unpublished threads stay private.' + (look ? ' You will review the result before it is published.' : '');
            const row = btn(' primary', 'one', 'add', (look ? 'Preview adding to ' : 'Add to ') + cap + ` (version ${v})`)
              + (n ? btn('', 'above', 'add', (look ? 'Preview adding this and the ' : 'Add this and the ') + aboveWords + ' to it') : '')
              + btn('', 'one', 'new', look ? 'Preview as a new post' : 'Publish as a new post') + closeBtn;
            return `<h2>${esc(pubCap('Publish ' + words.head))}</h2><p class="pubq">${esc(first)}</p>${err}${lookSay}${queueSay}${uptoSay}
              <p>${esc(sentence)}</p>${pubPromptsHtml()}<div class="pubbtns">${row}</div>`;
          }
          return `<h2>${esc(pubCap('Publish ' + words.head))}</h2><p class="pubq">${esc(first)}</p>${err}${lookSay}${queueSay}${uptoSay}
            <p>${look ? `Turn ${esc(words.into)} into a short post on your own site. Nothing is published yet: first you will see exactly what would be.` : `Turn ${esc(words.into)} into a short post on your own site. Choosing one of these publishes it now: there is no further step.`}</p>
            ${pubPromptsHtml()}<div class="pubbtns"><button class="pbtn primary" type="button" data-act="pub-scope" data-scope="one">${esc(pubCap((look ? 'Prepare ' : 'Publish ') + words.head))}</button>
            ${n ? `<button class="pbtn" type="button" data-act="pub-scope" data-scope="above">${look ? 'This thread and the ' + aboveWords : 'Publish this thread and the ' + aboveWords}</button>` : ''}${closeBtn}</div>`;
        }
        case 'starting':
          return `<h2>Preparing your post…</h2><ol class="pubsteps"><li class="now"><span class="pubtick">•</span><span class="pubword">${esc(CFG.PUB_STEP_WORDS.note)}</span><span class="pubnow">now</span></li></ol><div class="pubbtns">${closeBtn}</div>`;
        case 'working':
          return `<h2>Preparing your post…</h2>${pubFor(run)}${pubStepsHtml(run)}<p class="pubquiet">Nothing is published yet.</p><div class="pubbtns">${closeBtn}</div>${pubDetailsHtml(run)}`;
        case 'waiting':
          return `<h2>A publish is waiting</h2>${pubFor(run)}<p>It is ${esc(String(run.mode || 'under way').replace(/_/g, ' '))}. Open it to carry on.</p>
            <div class="pubbtns"><button class="pbtn primary" type="button" data-act="pub-review">Open it</button>${closeBtn}</div>`;
        case 'confirming': {
          const pic = pubPicHtml(run);
          const edit = run.kind === 'edit';
          return `<h2>${edit ? 'This updates your post (version ' + esc(run.version) + ')' : 'Publish this?'}</h2>${edit ? '' : pubFor(run)}
            ${edit && run.changelog ? `<p class="pubchange">${esc(run.changelog)}</p>` : ''}
            ${pic}${pic && D.pub.pic.state === 'ready' ? '' : pubReadingHtml(run)}
            ${run.preview_url && !pic ? `<p><a class="pubseeit" href="${esc(safeHttp(run.preview_url))}" target="_blank" rel="noopener noreferrer">See how it will look</a> <span class="pubquiet">it can take a few seconds to appear</span></p>` : ''}
            ${run.notify ? `<p class="pubnotify">${esc(run.notify)}.</p>` : ''}
            ${pubLeftOutHtml(run)}
            ${run && run.forms_moved === true ? `<p class="pubquiet">${esc('Older agent passages in this post will now show their formatting.')}</p>` : ''}
            ${Number(run.further) > 0 ? `<p class="pubfurther">${Number(run.further) === 1 ? 'One further message' : esc(String(Number(run.further))) + ' further messages'} of this thread will now be included.</p>` : ''}
            ${pubReasonsHtml(run)}
            ${err}
            <div class="pubbtns"><button class="pbtn primary" type="button" data-act="pub-confirm">${edit ? 'Publish version ' + esc(run.version) : esc(pubCap('Publish ' + pubWordsFor(((D.page && D.page.threads) || []).find(x => x && x.id === P.thread), run.extent === 'upto' ? 'upto' : 'whole').head))}</button><button class="pbtn" type="button" data-act="pub-cancel">Cancel</button>${closeBtn}</div>`;
        }
        case 'running':
          return `<h2>Publishing…</h2>${pubFor(run)}${pubStepsHtml(run)}${err}<div class="pubbtns">${closeBtn}</div>${pubDetailsHtml(run)}`;
        case 'done': {
          const pub = run.published || {};
          const a = safeHttp(pub.address);
          return `<h2>${run.kind === 'edit' ? 'Version ' + esc(run.version) + ' is live' : 'Live'}</h2><p>${esc(pub.title || run.title || 'Your post')}${a ? ': <a href="' + esc(a) + '" target="_blank" rel="noopener noreferrer">' + esc(a) + '</a>' : ' is on your site.'}</p>
            ${pub.record_error ? `<p class="puberr">${esc(pub.record_error)}</p>` : ''}${pubStepsHtml(run)}<div class="pubbtns">${closeBtn}</div>`;
        }
        case 'problem': {
          if (!run.id) return `<h2>Could not publish</h2><p class="puberr">${esc(P.error || 'Something went wrong.')}</p><div class="pubbtns">${closeBtn}</div>`;
          const can = run.can || [];
          const interrupted = /^interrupted_/.test(String(run.mode || ''));
          const refused = run.mode === 'abandon_failed';
          const sentence = refused ? 'Your site could not give this publish up.' + (run.abandon_failure ? ' ' + run.abandon_failure : '')
            : interrupted ? 'The companion stopped while this was under way.' : CFG.pubFailureOf(run) || 'Something went wrong.';
          const tries = run.tries > 1 ? `<p class="pubquiet">Tried ${esc(run.tries)} times.</p>` : '';
          const btn = (act, label, primary) => `<button class="pbtn${primary ? ' primary' : ''}" type="button" data-act="${act}">${label}</button>`;
          const buttons = [
            can.indexOf('retry') !== -1 ? btn('pub-retry', 'Try again', true) : '',
            can.indexOf('continue') !== -1 ? btn('pub-continue', 'Carry on', true) : '',
            can.indexOf('stop-and-continue') !== -1 ? btn('pub-stop-continue', 'Stop the earlier step and carry on', true) : '',
            can.indexOf('abandon') !== -1 ? btn('pub-abandon', refused ? 'Try giving it up again' : 'Start over', false) : '',
            can.indexOf('stop-and-abandon') !== -1 ? btn('pub-stop-abandon', 'Stop the earlier step and start over', false) : '',
            can.indexOf('forget') !== -1 ? btn('pub-forget', P.ask === 'forget' ? 'Yes, forget it' : 'Forget this run', false) : '',
          ].join('');
          return `<h2>${refused ? 'Not given up yet' : interrupted ? 'Stopped part-way' : 'Not published'}</h2>${pubFor(run)}${pubStepsHtml(run)}
            <p class="puberr">${esc(sentence)}</p>${run.unsure ? `<p class="pubunsure">${esc(run.unsure)}</p>` : ''}${tries}${err}
            ${run.earlier_step === 'alive' ? '<p class="pubquiet">The earlier step is still running on the companion\'s machine: stop it first.</p>' : ''}
            ${run.earlier_step === 'unknown' ? '<p class="pubquiet">The earlier step may still be running and cannot be identified safely, so it is neither stopped nor run again.</p>' : ''}
            ${P.ask === 'forget' ? '<p class="puberr">Forgetting runs nothing and stops nothing. Press again to confirm.</p>' : ''}
            ${run.tainted ? `<p class="puberr">${esc(run.tainted)}</p>` : ''}
            <div class="pubbtns">${buttons}${closeBtn}</div>${pubDetailsHtml(run)}`;
        }
        default: return '';
      }
    }
    function paintPub() {
      const el = D.el && D.el.pubdlg;
      if (!D.mounted || !el) return;
      if (D.pub.view === 'closed' || pubQuiet()) { el.hidden = true; el.innerHTML = ''; if (typeof render === 'function') render(); return; }
      const html = `<div class="pubcard" data-view="${esc(D.pub.view)}" data-mode="${esc((D.pub.run && D.pub.run.mode) || '')}">${pubBody()}</div>`;
      // new buttons (or a dialog that was hidden) start settling; the same markup painted again changes nothing
      if (html !== el.innerHTML || el.hidden) {
        const before = el.querySelector ? [...el.querySelectorAll('.pbtn')].map(b => b.outerHTML).join('') : '';
        const openDetails = el.querySelector && el.querySelector('details.pubdetails[open]');
        el.innerHTML = html;
        if (openDetails) { const d = el.querySelector('details.pubdetails'); if (d) d.open = true; }
        const after = el.querySelector ? [...el.querySelectorAll('.pbtn')].map(b => b.outerHTML).join('') : '';
        // a step's elapsed time ticking over is not new buttons: only a change of buttons (or a dialog that was hidden) settles them;
        // the dialog is shown FIRST, so the box recorded is the one on screen; any other change of the box settles through the card's watch
        const shown = !el.hidden;
        el.hidden = false;
        pubWatchCard();
        if (!shown || before !== after) pubArm('settling'); else pubArmMoved();
      }
      pubWatchButtons();
      if (typeof render === 'function') render();
    }

    // ---- Copy for Blygger Studio ---------------------------------------------
    // The companion renders the page as Studio's markdown (studio-paste.mjs) and
    // sends it back; this puts EXACTLY that text on the clipboard and says so in
    // the footbar. The text is never altered here, and nothing is sent anywhere:
    // no Studio is asked, no token is held. Plain text only: it is markdown the
    // person pastes into an editor, and a rich flavour would paste as formatted
    // text, not as the source.
    function copyPlain(text) {
      const nav = typeof navigator !== 'undefined' ? navigator : null;
      if (nav && nav.clipboard && typeof nav.clipboard.writeText === 'function') {
        return nav.clipboard.writeText(text).then(() => true, () => legacyCopy(null, text));
      }
      return Promise.resolve(legacyCopy(null, text));
    }
    async function doCopyStudio() {
      setFootNote('busy', 'copying…');
      let r = null;
      try { r = await cb('onExportStudio')(D.exportMode); } catch (_) { r = null; }
      if (!r || r.ok === false || typeof r.text !== 'string' || !r.text) {
        setFootNote('error', (r && r.error) || 'could not make the copy for Blygger Studio');
        return;
      }
      if (!await copyPlain(r.text)) {
        setFootNote('error', 'the browser would not let Discuss use the clipboard; nothing was copied');
        return;
      }
      const g = r.gaps;
      const left = Array.isArray(r.left_out) ? r.left_out : [];
      const said = 'copied for Blygger Studio (' + r.text.length + ' characters): paste it into a new draft'
        + (left.length ? ' · ' + left.join(', ') : '')
        + (g && g.unfilled ? ` · ${g.unfilled} gap${g.unfilled === 1 ? '' : 's'} not filled, Studio can fill ${g.unfilled === 1 ? 'it' : 'them'}` : '');
      setFootNote(r.warning || left.length || (g && g.unfilled) ? 'warning' : 'info', r.warning ? said + ' — ' + r.warning : said);
    }

    // ---- which export ------------------------------------------------------
    // Two modes, one click each: the whole conversation, or the reading
    // without it. The last choice is remembered (content.js persists it) and
    // preselected, so the second export of a session is one click on the same
    // row it was last time.
    const EXPORT_PICK = [
      ['comments', 'My notes only', 'highlights and what you wrote'],
      ['all', 'My notes and the agents\' replies', 'the agents\' words in callout boxes'],
    ];
    function paintExportPick() {
      if (!D.mounted || !D.el.exportpick) return;
      D.el.exportpick.innerHTML =
        `<div class="pop-head">Export to Obsidian</div>` +
        EXPORT_PICK.map(([mode, name, why]) =>
          `<button class="xrow${mode === D.exportMode ? ' on' : ''}" type="button" role="menuitem"
             data-act="export-run" data-mode="${esc(mode)}"${mode === D.exportMode ? ' aria-current="true"' : ''}>
             <span class="xname">${esc(name)}</span><span class="xwhy">${esc(why)}</span></button>`).join('')
        // …and, on a PDF in the plugin's own viewer, the export that is not a
        // note at all: a COPY OF THE PDF with this margin written into it as
        // standard annotations. It sits here rather than behind a control of
        // its own because "export" is the question the reader already came to
        // this button with; what changes is where it lands. Never remembered
        // as the crystal's mode (see pickExport) — the pages list's one-click
        // export means Obsidian, and always did.
        + (PDF.canExport
          ? `<div class="pop-head second">…or into the PDF</div>` +
            `<button class="xrow" type="button" role="menuitem" data-act="export-run" data-mode="pdf">
               <span class="xname">Annotated copy</span>
               <span class="xwhy">the discussion as Acrobat comments, downloaded</span></button>`
          : '')
        // …and the other note that is not for the vault: Markdown for pasting
        // into Blygger Studio's compose screen. A destination, not a mode, so
        // like the PDF it is never remembered as the crystal's mode. Not in the
        // library, which has no page to quote.
        + (D.page && !isLibraryUrl(D.page.url)
          ? `<div class="pop-head second">…or into Blygger Studio</div>` +
            `<button class="xrow" type="button" role="menuitem" data-act="export-run" data-mode="studio">
               <span class="xname">Copy for Blygger Studio</span>
               <span class="xwhy">markdown to paste into Studio's compose screen; clipboard only</span></button>`
          : '')
        + responseRowHtml();
      D.el.exportpick.hidden = false;
    }
    // WHETHER THE NOTE IS A RESPONSE to this page — Blygger's "stub" (spec
    // §10.6). One field on the page record, export_response, one of the
    // companion's RESPONSE_MODES ('not-a-response', the default, or
    // 'response'), shown here as one toggle row because the export is where
    // it takes effect: the note gains blyg_stub_of, naming this post (and
    // version) on a Blygger post, or this page's address on any other page.
    // Not offered in the library, which is no page.
    // the one rule, shared with the companion (config.js responseOf): the
    // reader's stored choice, else on by default on a Blygger post's own page
    const isResponse = () => !!D.page && CFG.responseOf(D.page, D.blyg.mode) === 'response';
    function responseRowHtml() {
      // only where a response can name its target: a web page (not a PDF on
      // this computer, a file or the library)
      if (!D.page || !/^https?:\/\//i.test(String(D.page.url || ''))) return '';
      const on = isResponse();
      const post = D.blyg.mode === 'blyg';
      return `<div class="pop-head second">The note is…</div>`
        + `<button class="xrow xresp${on ? ' on' : ''}" type="button" role="menuitemcheckbox" aria-checked="${on}"
             data-act="export-response"><span class="xcheck" aria-hidden="true">${on ? '✓' : ''}</span>`
        + `<span class="xtext"><span class="xname">a response to this ${post ? 'post' : 'page'}</span>`
        + `<span class="xwhy">${esc(on ? 'adds blyg_stub_of to the front matter; click to undo'
          : 'adds blyg_stub_of naming this ' + (post ? 'post and the version you read' : 'page'))}</span></span></button>`;
    }
    async function toggleResponse() {
      if (!D.page) return;
      const next = isResponse() ? 'not-a-response' : 'response';
      let r = null;
      try { r = await cb('onExportResponse')(next); } catch (_) { r = null; }
      if (!r || r.ok === false) { setFootNote('error', (r && r.error) || 'could not change that'); return; }
      // the page broadcast brings the record back too; the row answers now
      // stored either way: once chosen, the default no longer applies
      D.page.export_response = next;
      if (popIs('export')) paintExportPick();
    }
    // ---- the feed icon's first use: which reader? (config.js readerAction says "choose") -------------------------------------
    // No reader address is saved (the companion serves no reading page): ask for the address of the person's Hub or feed reader (saved as reader_url after the background validates it). Either is changeable later on the
    // options page. The answer goes through the page's callback (content.js onReaderChoice -> the background), which opens the tab.
    function paintReaderChooser(err) {
      if (!D.mounted || !D.el.readerpick) return;
      D.el.readerpick.innerHTML =
        `<div class="pop-head">Where do you read blygs?</div>` +
        `<label class="reader-url"><span class="xwhy">Paste the address of your Hub or feed reader</span>` +
        `<input type="url" class="reader-input" placeholder="https://" spellcheck="false" autocomplete="off"></label>` +
        `<button class="xrow" type="button" data-act="reader-ext"><span class="xname">Use that reader</span>` +
        `<span class="xwhy">the feed icon will open it from now on</span></button>` +
        (err ? `<div class="reader-err" role="alert">${esc(err)}</div>` : '');
      D.el.readerpick.hidden = false;
    }
    function openReaderChooser() {
      if (!D.mounted) return;
      setPopover('reader');
      paintReaderChooser('');
    }
    async function chooseReader(choice) {
      const input = D.el.readerpick && D.el.readerpick.querySelector('.reader-input');
      const r = await cb('onReaderChoice')({ choice, url: input ? input.value : '' });
      if (r && r.ok) { if (popIs('reader')) setPopover('none'); return; }
      paintReaderChooser((r && r.error) || 'That did not work.');
    }
    function openExportPick() {
      if (!D.mounted) return;
      setPopover('export');
      paintExportPick();
      if (typeof document !== 'undefined') document.addEventListener('mousedown', onExportDown, true);
    }
    function closeExportPick() { if (popIs('export')) setPopover('none'); }
    const onExportDown = e => { if (!D.host || !D.host.contains(e.target)) closeExportPick(); };
    // Choosing is also remembering: the next export, here or from a row in the
    // pages list, uses this until it is changed again.
    function pickExport(mode) {
      // the annotated PDF is a different destination, not a different mode:
      // it is not remembered, and the crystal keeps whatever Obsidian export
      // the reader last chose
      if (mode === 'pdf') { closeExportPick(); doExportPdf(); return; }
      // …and so is the copy for Blygger Studio: the clipboard, not the vault
      if (mode === 'studio') { closeExportPick(); doCopyStudio(); return; }
      D.exportMode = mode === 'comments' ? 'comments' : 'all';
      closeExportPick();
      rememberExportMode();
      if (D.view === 'pages') renderPages();   // the rows' tooltips name the mode
      doExport(D.exportMode);
    }

    // ---- filing this page in a council project ---------------------------
    //
    // The motivating case: the reader is marking up the second draft of a
    // manuscript, and everything said about the FIRST draft is in a council
    // project — chats the bots could read but have never been given a reason
    // to. Filing the page there is the reason.
    //
    // Two ways in, and they end in the same POST. The reader opens this
    // picker; or a bot, on a page filed nowhere, ends its reply saying where
    // it thinks the page belongs, and that becomes a chip with a button on it
    // (fileChipHtml). Bots never file anything. The reader always clicks.
    function paintProjPick() {
      if (!D.mounted || !D.el.projpick) return;
      const P = D.projects;
      const filed = new Set((P.filed || []).map(f => `${f.root}\u0000${f.id}`));
      let body;
      const reading = isLoading(P) && !P.list;
      if (reading) body = '<div class="pop-note">reading your council…</div>';
      else if (P.err) body = `<div class="pop-note err">${esc(P.err)}</div>`;
      else if (!(P.list || []).length) {
        // Not an error, and worth saying properly: the roster is drawn from
        // council roots the reader has already vouched for, and a reader who
        // has never opened a project artifact page has vouched for none.
        body = '<div class="pop-note">No council projects yet. Open a file from '
          + 'your council\u2019s <code>projects/</code> folder once and say yes '
          + 'to the card, and its projects appear here.</div>';
      } else {
        body = P.list.map(pr => {
          const key = `${pr.root}\u0000${pr.id}`;
          const on = filed.has(key);
          const chats = (pr.chats || []).map(c => c.title).filter(Boolean);
          // the peek: enough to tell two similarly-named projects apart
          // without opening either
          const peek = [
            chats.length ? chats.join(' · ') : '',
            (pr.files || []).length ? (pr.files || []).join('  ') : '',
          ].filter(Boolean).join('\n');
          return `<button class="xrow projrow${on ? ' on' : ''}" type="button" role="menuitemcheckbox"
             aria-checked="${on ? 'true' : 'false'}"
             ${D.projects.busy === key ? 'disabled' : ''}
             data-act="proj-file" data-root="${esc(pr.root)}" data-pid="${esc(pr.id)}"
             data-on="${on ? '1' : ''}">
             <span class="xname">${on ? '\u2713 ' : ''}${esc(pr.title)}${
               pr.status !== 'active' ? ' <span class="parch">archived</span>' : ''}</span>
             <span class="xwhy">${esc(peek || pr.next_action || pr.id)}</span></button>`;
        }).join('');
      }
      // \u2026and the row that is not a project: start one. Last, because it is the
      // answer only when none of the rows above is \u2014 and it is the same act the
      // bots may offer (POST /project-create), reached by hand.
      const roots = P.roots || [];
      const rootPick = roots.length > 1
        ? `<select class="mkpick" data-role="new-root">${roots.map(r =>
          `<option value="${esc(r)}">${esc(String(r).split('/').pop() || r)}</option>`).join('')}</select>`
        : '';
      const newRow = P.newOpen
        ? `<div class="xrow newproj open">
             <input class="mkbrief" type="text" data-role="new-title" placeholder="what is the project called?">
             ${rootPick}
             <button class="rebtn yes" data-act="proj-new-go" type="button"${
               D.projects.busy === 'new' ? ' disabled' : ''}>Start it</button>
           </div>`
        : `<button class="xrow newproj" type="button" data-act="proj-new-open">
             <span class="xname">+ new project</span>
             <span class="xwhy">start one for this page</span></button>`;
      const network = P.network;
      const networkPanel = network ? `<div class="pop-head second">Work this reading can feed</div>
        <div class="pop-note">Link it to an existing draft or paper. The file stays where it is.</div>
        <input class="mkbrief" data-role="network-find" type="search" aria-label="Find a draft or paper" placeholder="Find a draft or paper…" value="${esc(P.networkQuery || '')}">
        <div data-network-results>${networkOutputRows()}</div>
        ${(network.candidates || []).length ? '<div class="pop-head second">Possibly related projects</div>' + network.candidates.map(c =>
          `<button class="xrow" type="button" data-act="proj-file" data-root="${esc(network.root)}" data-pid="${esc(c.project)}" data-on=""><span class="xname">${esc(c.title)}</span><span class="xwhy">${esc(c.reason)}</span></button>`).join('') : ''}
        <button class="xrow" type="button" data-act="network-map"><span class="xname">Project connections ↗</span><span class="xwhy">See outputs, readings and the evidence behind connections</span></button>` : '';
      D.el.projpick.innerHTML =
        '<div class="pop-head">File this page in\u2026</div>'
        + networkPanel
        + (network ? '<div class="pop-head second">Projects</div>' : '')
        + body
        + (reading || P.err ? '' : newRow)
        + '<div class="pop-note foot">Filing is a read: the bots get what these '
        + 'projects already know. Nothing here is moved or written \u2014 except a '
        + 'new project, which is a new folder in your council.</div>';
      D.el.projpick.hidden = false;
      const find = D.el.projpick.querySelector('[data-role="network-find"]');
      if (find) find.oninput = () => { P.networkQuery = find.value;
        D.el.projpick.querySelector('[data-network-results]').innerHTML = networkOutputRows(); };
    }
    function networkOutputRows() {
      const P = D.projects, network = P.network;
      if (!network) return '';
      const query = String(P.networkQuery || '').trim().toLowerCase();
      const filed = (P.filed || []).filter(p => p.root === network.root).map(p => p.id);
      const rows = (network.outputs || []).filter(o => query ? String(o.title).toLowerCase().includes(query)
        : (o.projects || []).some(id => filed.includes(id))).slice(0, 10);
      if (!rows.length) return `<div class="pop-note">${query ? 'No matching output. You can create a project above.' : 'Search by the title of an existing post or paper.'}</div>`;
      return rows.map(o => `<button class="xrow" type="button" data-act="network-output" data-output="${esc(o.id)}" data-root="${esc(network.root)}"><span class="xname">${esc(o.title)}</span><span class="xwhy">${esc((o.projects || []).map(id => network.projects.find(p => p.id === id)?.title || id).join(' · ') || 'A project will be created when you link this reading')}</span></button>`).join('');
    }
    async function linkNetworkOutput(btn) {
      D.projects.err = '';
      try { await cb('onLinkOutput')(btn.dataset.root, btn.dataset.output); await openProjPick(); }
      catch (e) { D.projects.err = e.message || 'Could not link that output'; paintProjPick(); }
    }
    async function openProjPick() {
      if (!D.mounted) return;
      setPopover('projects');
      // a re-open re-reads behind the list it already has; only a first read
      // says "reading your council…" (projectsReading)
      if (canLoadMove(D.projects, 'ask')) loadMove(D.projects, 'ask');
      D.projects.err = '';
      paintProjPick();
      if (typeof document !== 'undefined') document.addEventListener('mousedown', onProjDown, true);
      try {
        const r = await cb('onProjects')();
        D.projects.list = (r && r.projects) || [];
        D.projects.filed = (r && r.filed) || [];
        D.projects.roots = (r && r.roots) || [];
        D.projects.network = (r && r.network) || null;
        if (canLoadMove(D.projects, 'got')) loadMove(D.projects, 'got');
      } catch (e) {
        if (canLoadMove(D.projects, 'lost')) loadMove(D.projects, 'lost', (e && e.message) || 'could not read your council');
        else D.projects.err = (e && e.message) || 'could not read your council';
      }
      if (popIs('projects')) paintProjPick();
    }
    function closeProjPick() { if (popIs('projects')) setPopover('none'); }
    const onProjDown = e => { if (!D.host || !D.host.contains(e.target)) closeProjPick(); };

    // The one mutation, shared by the picker and the bot's chip. Attaching is
    // a toggle in the picker and always an attach from a chip — a chip is an
    // offer, and clicking it means yes.
    async function fileInProject(root, id, attach) {
      const key = `${root}\u0000${id}`;
      D.projects.busy = key;
      D.projects.err = '';
      if (popIs('projects')) paintProjPick();
      try {
        const r = await cb('onFileProject')(root, id, attach);
        D.projects.filed = (r && r.filed) || [];
      } catch (e) {
        D.projects.err = (e && e.message) || 'could not file this page';
      }
      D.projects.busy = '';
      if (popIs('projects')) paintProjPick();
      paintFiled();
      render();
    }

    // The header line: which projects this page is filed under. Same slot the
    // project-artifact page uses for "part of project X", because it is the
    // same sentence about the same kind of belonging.
    function paintFiled() {
      if (!D.mounted || !D.el.filein) return;
      D.el.filein.hidden = !D.owner;
      const n = (D.projects.filed || []).length;
      D.el.filein.classList.toggle('on', n > 0);
      D.el.filein.title = n
        ? `Filed in ${(D.projects.filed || []).map(f => f.id).join(', ')}`
        : 'File in a council project';
    }

    // The door to the quiz, and its only piece of information: how many are
    // waiting. Owner-only, like the vault itself.
    function paintQuiz() {
      const el = D.el.quiz;
      if (!D.mounted || !el) return;
      el.hidden = !D.owner;
      const n = Number(D.questions.due) || 0;
      const badge = el.querySelector('.qdue');
      if (badge) { badge.textContent = n > 99 ? '99+' : String(n); badge.hidden = !n; }
      el.classList.toggle('on', n > 0);
      el.title = n ? `Quiz — ${n} question${n === 1 ? '' : 's'} due` : 'Quiz — nothing due';
    }
    // How many are due, asked of the companion rather than counted here: the
    // vault is global (one bank, every page) and this drawer only ever knows
    // about one page.
    async function refreshDue() {
      if (!D.owner) return;
      let r;
      try { r = await cb('onQuestionCounts')(); } catch { r = null; }
      if (!r || r.ok === false) return;
      D.questions.due = (r.counts && r.counts.due) || 0;
      // …and which threads on this page have minted one. A card that produced
      // a memory says so (below); one whose card the reader has since deleted
      // from the vault stops saying it on the next answer, because this map is
      // replaced wholesale rather than merged.
      const was = JSON.stringify(D.questions.threads || {});
      D.questions.threads = (r.threads && typeof r.threads === 'object') ? r.threads : {};
      // …and what this page has due, which is the Memorize tab's badge. The
      // tab's own load overwrites it with whatever scope the reader chose;
      // until they open it, "due here" is the honest number to show.
      if (r.pageCounts && D.memory.scope === 'page') D.memory.counts = r.pageCounts;
      paintQuiz();
      paintTabs();
      if (JSON.stringify(D.questions.threads) !== was) render();
    }

    // ---- the Memorize tab -------------------------------------------------
    //
    // THE SAME VAULT AND THE SAME SCHEDULE, in the column beside the reading.
    // Everything here answers through /quiz-answer, which is the endpoint the
    // scriptless quiz posts to, so SM-2's record on disk is written once and
    // by one place. What is local is the ORDER of this sitting — a card got
    // wrong comes back MEM_REQUEUE places later — and that is memory-only for
    // the same reason the server's sitting is: every consequence of an answer
    // is on disk before the drawer hears about it, so a reload costs the order
    // and nothing else.
    const MEM_REQUEUE = 3;
    async function loadMemory(keepScope) {
      if (!D.owner) return;
      const M = D.memory;
      if (canLoadMove(M, 'ask')) loadMove(M, 'ask');
      M.error = '';
      renderMemory();
      let r;
      try { r = await cb('onMemoryCards')({ scope: keepScope || M.scope }); } catch { r = null; }
      if (!r || r.ok === false) {
        const why = (r && r.error) || 'the companion did not answer';
        if (canLoadMove(M, 'lost')) loadMove(M, 'lost', why, 'error'); else M.error = why;
        renderMemory(); return;
      }
      if (canLoadMove(M, 'got')) loadMove(M, 'got');
      M.scope = r.scope || 'page';
      M.scopes = r.scopes || [];
      M.counts = r.counts || {};
      M.queue = (r.cards || []).slice();
      M.i = 0; M.last = null; M.asked = 0; M.right = 0;
      // Arriving with a thread in mind (its "filed as a memory · view"): start
      // the sitting on that thread's own question rather than wherever the
      // schedule was pointing. Only reorders what is already due — the tab
      // never shows a card the schedule is resting, on any road in.
      if (M.focus) {
        const at = M.queue.findIndex(c => c && ((c.source || {}).thread_id === M.focus || c.id === M.focus));
        if (at > 0) M.queue.unshift(M.queue.splice(at, 1)[0]);
        M.focus = '';
      }
      paintTabs();
      renderMemory();
    }

    const memCard = () => (D.memory.queue[D.memory.i] || null);

    async function answerMemory(choice) {
      const M = D.memory;
      const card = memCard();
      if (!card || M.last) return;
      const r = await cb('onQuizAnswer')(card.id, choice);
      if (!r || r.ok === false) { M.error = (r && r.error) || 'that answer did not save'; renderMemory(); return; }
      M.last = { id: card.id, choice, correct: !!r.correct, card: r.card || card };
      M.asked += 1;
      if (r.correct) M.right += 1;
      // …and the one thing the schedule on disk cannot express: a card got
      // wrong must come back before the reader stands up. SM-2 has already
      // made it due this instant; this is what actually asks it again.
      else M.queue.splice(Math.min(M.i + 1 + MEM_REQUEUE, M.queue.length), 0, r.card || card);
      refreshDue();
      renderMemory();
    }

    // TWO WAYS A CARD LEAVES, and they are not the same thing.
    //
    //   "seems wrong"  parks it: out of rotation, everything kept, waiting to
    //                  be rewritten (a bot wrote it; the reader disagreeing
    //                  with a card is a complaint about the card, not about
    //                  the passage they chose to remember).
    //   "discard"      drops it: this was not worth remembering after all, and
    //                  the row goes. No confirm — the reader is deleting one
    //                  machine-written question out of their own bank, which
    //                  is a smaller act than the dialog would be — but never
    //                  silent either: the pane says which of the two happened.
    //
    // Both take the card out of THIS sitting as well as out of the vault, or
    // the requeued copy of a wrong answer would come back after it was gone.
    async function retireMemory(id, how) {
      const M = D.memory;
      const r = await cb(how === 'drop' ? 'onQuizDiscard' : 'onQuizFlag')(id);
      if (!r || r.ok === false) { M.error = (r && r.error) || 'that did not save'; renderMemory(); return; }
      const before = M.queue.slice(0, M.i).filter(c => c && c.id === id).length;
      M.queue = M.queue.filter(c => c && c.id !== id);
      M.i = Math.max(0, M.i - before);
      M.last = null;
      // …and the count of what is RESTING has to move with it, or the
      // caught-up line goes on counting a card that is no longer there.
      M.counts = { ...M.counts, live: Math.max(0, (Number(M.counts.live) || 0) - 1) };
      M.note = how === 'drop' ? 'discarded — it has left the vault' : 'parked for revision — it stops being asked';
      const mine = M.note;
      setTimeout(() => { if (D.memory.note === mine) { D.memory.note = ''; renderMemory(); } }, 4000);
      refreshDue();
      renderMemory();
    }

    function nextMemory() {
      const M = D.memory;
      M.last = null;
      M.i += 1;
      renderMemory();
    }

    const MEM_LETTER = ['A', 'B', 'C', 'D', 'E'];

    function memScopesHtml() {
      const M = D.memory;
      if (!M.scopes.length) return '';
      // ONE BANK, LOOKED AT FROM WHERE THE READER IS STANDING — this page, or
      // a project it is filed in. Never "everything": that is the quiz's own
      // job at its own address, and offering it here as well would be two
      // homes for one archive.
      return `<div class="memscopes">${M.scopes.map(s => `<button class="memchip${
        s.id === M.scope ? ' on' : ''}" data-act="mem-scope" data-scope="${esc(s.id)}" type="button"
        title="${esc(`${s.due} due of ${s.live} filed`)}">${esc(s.label)}<span class="n">${
  Number(s.due) || 0}</span></button>`).join('')}</div>`;
    }

    // Where a card came from, in the drawer's own terms: a thread on THIS page
    // is a jump (the passage is right there in the document), a card from
    // another page in a project scope is a door to the reading room. Both
    // resolve against what still exists — a deleted thread just leaves the
    // page link, and neither is ever drawn as a dead one.
    function memTraceHtml(card) {
      const s = (card && card.source) || {};
      const here = (D.page && D.page.url) === s.url;
      const thread = here && ((D.page && D.page.threads) || []).some(t => t && t.id === s.thread_id);
      if (thread) {
        return `<div class="fromdisc frommem"><span>from a discussion on this page</span>
          <button class="rebtn" type="button" data-act="strike-view" data-target="${esc(s.thread_id)}"
            title="go to the passage this question was made from">trace</button></div>`;
      }
      if (!s.page_key) return '';
      return `<div class="fromdisc frommem"><span>from ${esc(s.title || 'a page you read')}</span>
        <button class="rebtn" type="button" data-act="mem-page" data-key="${esc(s.page_key)}"
          title="open this page in the reading room">trace</button></div>`;
    }

    function memBodyHtml() {
      const M = D.memory;
      if (isLoading(M) && !M.queue.length) return `<p class="memnote">reading the vault…</p>`;
      if (M.error) return `<p class="memnote bad">${esc(M.error)}</p>`;
      const card = M.last ? M.last.card : memCard();
      if (!card) {
        // Nothing due is the ordinary, healthy state of a vault and reads as
        // one: what is resting is a number, not a warning.
        const live = Number(M.counts.live) || 0;
        const pending = Number(M.counts.pending) || 0;
        return `<div class="memcard empty">
          <p class="memq">${live ? 'All caught up here.' : 'Nothing filed from here yet.'}</p>
          <p class="memnote">${live
            ? `${live} question${live === 1 ? '' : 's'} resting${pending ? ` · ${pending} being written` : ''}.`
            : 'Press ? on a comment, or select a passage and use the question tool.'}</p>
        </div>`;
      }
      const opts = card.options || [];
      if (!M.last) {
        return `<div class="memcard">
          <p class="memq">${esc(card.question)}</p>
          ${opts.map((o, i) => `<button class="memopt" data-act="mem-answer" data-choice="${i}" type="button">
            <span class="ol">${MEM_LETTER[i] || ''}</span><span>${esc(o)}</span></button>`).join('')}
          ${memTraceHtml(card)}
          ${memDupHtml(card)}
          ${memMinorHtml(card)}
        </div>`;
      }
      // THE WRONG-ANSWER MOMENT, IN A 320px COLUMN.
      //
      // The quiz page can put the why, the passage and the provenance in a
      // margin beside the question. There is no margin here, and the naive
      // translation — keep all four options as boxes, then squeeze the
      // explanation under them — spends the whole column on the thing the
      // reader has already finished with. So the card becomes a CORRECTION
      // SLIP instead:
      //
      //   · what they pressed shrinks to one struck line ("you said: B …").
      //     They know what they pressed; it needs acknowledging, not a box.
      //   · the distractors GO. They did their work at the moment of the tap,
      //     and after it they are three lines of plausible-sounding wrong
      //     answer sitting between the reader and the explanation.
      //   · the right answer is promoted to a slab of its own, labelled, in
      //     the confirm green — the only option still at full size, so there
      //     is nothing to compare it against and nothing to misread.
      //   · the why then gets the width that buys it: full column, serif, an
      //     accent rule down its left. That rule is the same hairline the
      //     margin cards wear on the quiz page — the same object, stacked
      //     rather than set beside.
      //   · and `next ›` sticks to the foot of the pane, so it is under the
      //     thumb (or the cursor) while the eye is still in the explanation.
      const right = !!M.last.correct;
      const answer = opts[card.answer] || '';
      const said = opts[M.last.choice] || '';
      return `<div class="memcard slip">
        <p class="memverdict ${right ? 'right' : 'wrong'}">${right ? '✓ right' : '✗ not quite'}</p>
        <p class="memq">${esc(card.question)}</p>
        ${right ? '' : `<p class="memsaid"><span class="lab">you said</span><span class="ol">${MEM_LETTER[M.last.choice] || ''}</span>
          <s>${esc(said)}</s></p>`}
        <div class="memanswer">
          <span class="ol">${MEM_LETTER[card.answer] || ''}</span>
          <span><b class="lbl">${right ? 'right answer' : 'the answer'}</b>${esc(answer)}</span>
        </div>
        ${card.why ? `<div class="memnote why"><b>why</b> ${esc(card.why)}</div>` : ''}
        ${(card.source && card.source.quote)
    ? `<div class="memnote src"><b>where it came from</b> <q>${esc(card.source.quote)}</q></div>` : ''}
        ${memTraceHtml(card)}
        ${memDupHtml(card)}
        <div class="memacts">
          <button class="rebtn memnext" data-act="mem-next" type="button">next ›</button>
          <span class="memscore">${M.right}/${M.asked} this sitting</span>
        </div>
        ${memMinorHtml(card)}
      </div>`;
    }

    // THE TWO QUIET EXITS, IN EVERY STATE THE CARD IS READ IN.
    //
    // They used to appear only after an answer, and the reader could not find
    // them: looking at a card they no longer wanted, the only way to be rid of
    // it was to answer it first — which grades a question they were trying to
    // delete. "Seems wrong" and "discard" are statements about the CARD, and a
    // card is on the screen before it is answered as much as after it. So the
    // row is drawn in both, in the same place, with the same words. Still
    // quiet, still under everything else, still no confirm dialog: findable
    // without ever competing with the question.
    const memMinorHtml = card => `<div class="memminor">
      <button class="rebtn" data-act="mem-flag" data-target="${esc(card.id)}" type="button"
        title="park this card for revision — it stops being asked until it is rewritten">seems wrong</button>
      <button class="rebtn" data-act="mem-drop" data-target="${esc(card.id)}" type="button"
        title="drop this question for good — it leaves the vault">discard</button>
    </div>`;

    // "This looks like a duplicate." The hint, in the drawer's register: what
    // was noticed, the other question in full, and one tap for each of the
    // three answers there are. A hint and not a dedupe engine — nothing merges,
    // nothing goes on its own, and "they are different" pins the pair so it is
    // never suggested again.
    function memDupHtml(card) {
      const d = card && card.dup;
      if (!d || !d.id) return '';
      return `<div class="memdup">
        <p class="memdupw">${d.why === 'thread'
    ? 'Another question came out of the same discussion:'
    : 'Another question here asks almost the same thing:'}</p>
        <p class="memdupq">${esc(d.question || '')}</p>
        <div class="memdupacts">
          <button class="rebtn" data-act="mem-dup-drop" data-target="${esc(d.id)}" type="button"
            title="keep the one you are looking at and drop the other">discard that one</button>
          <button class="rebtn" data-act="mem-dup-keep" data-target="${esc(card.id)}"
            data-other="${esc(d.id)}" type="button"
            title="keep both — you will not be asked about this pair again">they are different</button>
        </div>
      </div>`;
    }

    // The reader's veto. It writes through to the vault (both cards remember
    // the pair) and the hint goes at once — a hint that needed pressing twice
    // would be a nag.
    async function keepMemoryPair(id, other) {
      const M = D.memory;
      const r = await cb('onQuizKeep')(id, other);
      if (!r || r.ok === false) { M.error = (r && r.error) || 'that did not save'; renderMemory(); return; }
      for (const c of M.queue) if (c && (c.id === id || c.id === other)) delete c.dup;
      if (M.last && M.last.card) delete M.last.card.dup;
      M.note = 'kept both — they will not be paired again';
      const mine = M.note;
      setTimeout(() => { if (D.memory.note === mine) { D.memory.note = ''; renderMemory(); } }, 4000);
      renderMemory();
    }

    function renderMemory() {
      if (!D.mounted || !D.el.memory) return;
      const M = D.memory;
      D.el.memory.innerHTML = `${memScopesHtml()}${
        M.note ? `<p class="membeat">${esc(M.note)}</p>` : ''}${memBodyHtml()}`;
    }

    // ---- THE CHIP: one shape, four states, three features -----------------
    //
    // A bot cannot file a page, mark up a document or write a card. What it can
    // do is END A REPLY WITH AN OFFER, which the companion lifts off the words
    // and the drawer draws as a chip with a button on it. Three features do
    // this — filing, striking, the question vault — and each of them grew its
    // own renderer by copying the one before it, comments and all. The shape
    // was the same in all three and so was the state machine:
    //
    //   open      the offer, with what to click
    //   done      it was taken, and what came of it
    //   passed    it was not the one chosen, and may still be reached for
    //   refused   it never became a button, and why — NEVER silence, because a
    //             chip that simply did not appear is indistinguishable from an
    //             offer that was never made, and the bot's next sentence would
    //             be the reader's only account of it
    //
    // One builder now. The classes are unchanged and the harness asserts on
    // them: `.filechip` plus the feature's own class (`.strikechip`, `.qchip`)
    // plus the state. `body` goes in `.fcw` and `actions` in `.fcacts`, except
    // where `bare` says the chip is a single sentence with nothing to click —
    // which is what a `done` chip is.
    //
    // NOT the suggestion cards (`sgCardHtml`): those render the same four
    // states through a CSS vocabulary of their own (`.sgcard`/`.sgacts`, grown
    // during the suggest sprint). Merging the two stylesheets is the other half
    // of this and is designed-not-done — see the SPEC amendment.
    function chipHtml({ kind = '', state = '', body = '', actions = '', bare = false }) {
      const cls = ['filechip', kind, state].filter(Boolean).join(' ');
      if (bare) return `<div class="${cls}">${body}</div>`;
      return `<div class="${cls}"><span class="fcw">${body}</span>${
        actions ? `<span class="fcacts">${actions}</span>` : ''}</div>`;
    }

    // A bot's suggestion, as a chip under its reply. One step, inline, like
    // every other confirm in this drawer: the sentence is the whole of the
    // warning and the button is the whole of the act.
    function fileChipHtml(msg) {
      const f = msg && msg.file_in;
      // …and the other offer the same line can carry: none of the reader's
      // projects fits, and this page deserves one of its own. Same chip, same
      // one step, same rule — the bot names a title, the reader presses the
      // button, and nothing exists until they do.
      if (f && f.new && f.title) {
        // "was this one started?" is answered by what the companion told us it
        // made, never by slugifying the title here: one rule for turning a
        // title into a folder name, and it lives in workspace.mjs
        const made = (D.projects.started || []).indexOf(f.title) >= 0;
        if (made) {
          return chipHtml({ state: 'done', bare: true,
            body: `Started ${esc(f.title)}, and this page is filed in it.` });
        }
        const roots = Array.isArray(f.roots) ? f.roots : [];
        const pick = roots.length > 1
          ? `<select class="mkpick" data-role="new-root">${roots.map(r =>
            `<option value="${esc(r)}">${esc(String(r).split('/').pop() || r)}</option>`).join('')}</select>`
          : '';
        return chipHtml({
          body: `Start a project “<b>${esc(f.title)}</b>” for this page?${
            f.why ? ` — ${esc(f.why)}` : ''}`,
          actions: `${pick}<button class="rebtn" type="button" data-act="proj-new"
              data-title="${esc(f.title)}" data-why="${esc(f.why || '')}"
              data-root="${esc(roots[0] || '')}"
              ${D.projects.busy === 'new' ? 'disabled' : ''}>Start it</button>
            <button class="rebtn no" type="button" data-act="file-no">No</button>`,
        });
      }
      if (!f || !f.id) return '';
      const key = `${f.root}\u0000${f.id}`;
      const filed = (D.projects.filed || []).some(x => x.root === f.root && x.id === f.id);
      if (filed) {
        return chipHtml({ state: 'done', bare: true,
          body: `Filed in ${esc(f.title || f.id)}.` });
      }
      return chipHtml({
        body: `This looks like it belongs in <b>${esc(f.title || f.id)}</b>${
          f.why ? ` \u2014 ${esc(f.why)}` : ''}`,
        actions: `<button class="rebtn" type="button" data-act="file-yes"
            data-root="${esc(f.root)}" data-pid="${esc(f.id)}"
            ${D.projects.busy === key ? 'disabled' : ''}>File it</button>
          <button class="rebtn no" type="button" data-act="file-no">No</button>`,
      });
    }

    // The OTHER suggestion a bot can make, in the same shape as the filing one
    // and for the same reason: a bot cannot mark up a document and should not be
    // able to. It ends a reply with `strike: <reason>`, the companion lifts that
    // line off the words into `msg.strike`, and this is the button.
    //
    // WHAT "STRIKE IT" DOES, and the thing worth being clear about: it does NOT
    // convert this thread. It mints a SEPARATE strikeout on the same passage,
    // in the reader's name, carrying the one sentence and none of the
    // conversation — so the reader can delete this discussion afterwards and the
    // person receiving the PDF gets a clean red line signed by a human, with no
    // agentic chatter in the popup. The chip says so, because a button that
    // quietly created a second comment would be a surprise.
    // BOTH BOTS MAY SUGGEST, and the reader picks. Asking claude, then asking
    // codex, and comparing the two answers is the ordinary way this thread gets
    // used — so a chip belongs to a REPLY and never to a thread. Two suggestions
    // in one conversation are two chips, side by side, each in its own bubble,
    // each carrying its own bot's wording; there is no last-one-wins anywhere in
    // the path (the lift is `msg.strike`, exactly as filing's is `msg.file_in`).
    // A REPLY MAY CARRY SEVERAL, since 2026-08-29: one discussion routinely
    // concludes that two or three separate places have to change, and a thread
    // can only ever mint one card for its own quote. Each suggestion is its own
    // chip, in the order the bot wrote them, and each confirmed chip mints its
    // own card — all of them hanging off this same discussion. `from_idx` is
    // what tells them apart on the record, `strikesOf`'s shape is what lets a
    // reply written before the amendment render exactly as it always did.
    function strikeChipHtml(msg, threadId) {
      const list = Array.isArray(msg && msg.strikes)
        ? msg.strikes.filter(s => s && s.why)
        : (msg && msg.strike && msg.strike.why ? [msg.strike] : []);
      if (!list.length) return '';
      return list.map((s, i) => oneStrikeChipHtml(s, i, msg, threadId)).join('');
    }

    function oneStrikeChipHtml(s, idx, msg, threadId) {
      const ts = String(msg.ts || '');
      const key = ts + '#' + idx;
      // said no to, in this tab: the chip goes away and nothing anywhere
      // remembers it, exactly as a declined filing does
      if (D.strikes.declined.indexOf(key) >= 0) return '';
      const threads = (D.page && D.page.threads) || [];
      // REFUSED AT THE LIFT, and said out loud. A note that pointed back at
      // this conversation, or one too long to file without cutting it in half,
      // never becomes a button — but it must never become SILENCE either. The
      // reader watched the bot propose something; if the chip simply did not
      // appear they would have no way to tell a proposal that was dropped from
      // one that was never made, and the bot's next sentence ("done — the
      // passage is struck") would be the only account of it they had. So the
      // chip appears, quiet and buttonless, saying what happened. The bot is
      // told the same thing on its next turn here (store.strikeRefusedBlock).
      if (s.rejected) {
        const q = s.phrase ? ` (“${esc(s.phrase)}”)` : '';
        // which page was searched — the one the suggestion named, or this one
        const where = Number(s.page) > 0 ? `p. ${Number(s.page)}` : 'this page';
        const why = s.rejected === 'long'
          ? 'the note was too long to put on the document without cutting it'
          : s.rejected === 'capped'
            ? 'there were more suggestions in one reply than can be offered at once'
          : s.rejected === 'unlocatable'
            ? `the wording it named${q} is not on ${where}`
          : s.rejected === 'offpage'
            ? `the wording it named${q} is elsewhere in this document, not on ${where}`
          : s.rejected === 'ambiguous'
            ? `the wording it named${q} occurs more than once on ${where}`
          : s.rejected === 'covered'
            ? `the wording it named runs across part of another mark already on ${where}`
          : s.rejected === 'pageless'
            ? 'it named a page but no wording on it'
          : `the note refers to this discussion${q}, and the co-author will only see the passage`;
        // "Not CHANGED", not "not filed". "Filed" is the filing chip's verb —
        // this chip was copy-pasted from it and kept the word, but a strike is
        // never filed anywhere; it either marks the passage up or it does not.
        // (questionChipHtml, copied from the same original, got this right.)
        return chipHtml({ kind: 'strikechip', state: 'refused',
          body: `Not changed — ${why}. Nothing was marked up.` });
      }
      // THE PASSAGE, WHEN THE BOT NAMED ITS OWN. The reader's highlight was
      // short by a letter, or the change belongs a line further on; the
      // suggestion says which words it means and the chip SHOWS them, because
      // the click is about to put a red line there in the reader's name and
      // consent to a mark you cannot see is not consent.
      // …and WHERE, when the change lands on another page of this document. A
      // reader about to authorise a red line somewhere they cannot see must be
      // told which page it is going on before they click, not after.
      const onPage = Number(s.page) > 0
        ? `<span class="fcpage" title="${esc('the page this mark will be made on')}">p. ${Number(s.page)}</span>`
        : '';
      const named = s.passage
        ? `<span class="fcpassage" title="${esc('the wording this will be drawn on')}">“${esc(s.passage)}”</span>${onPage}`
        : '';
      // WHAT CAME OF THIS CHIP, if anything: the strike it produced. `from_msg`
      // says which REPLY was taken and `from_idx` which suggestion inside it,
      // because one reply may carry three. Read off the RECORD so it survives a
      // reload and another tab, with this session's own memory of the click as
      // the faster answer.
      const born = threads.find(t => t && isStruck(t) && t.from_thread === threadId
        && String(t.from_msg || '') === ts && (Number(t.from_idx) || 0) === idx);
      const anyBorn = threads.find(t => t && isStruck(t) && t.from_thread === threadId);
      const mineId = D.strikes.made[key] || (born ? born.id : '');
      if (mineId) {
        return chipHtml({ kind: 'strikechip', state: 'done', bare: true,
          body: `${D.strikes.updated[key] ? 'Note updated on the strikeout, in your name.'
            : 'Struck through, in your name.'}
          <button class="rebtn" type="button" data-act="strike-view" data-target="${esc(mineId)}">view</button>` });
      }
      // …and the OTHER suggestions, once one has been taken. They no longer
      // RETIRE. That was right while the only thing a second click could do was
      // put a second red line over one passage — but the failure this feature
      // actually hit was the opposite one: the note that was taken came out
      // wrong (a pointer at the discussion, a sentence cut mid-word), the bot
      // reissued it properly, and the reader had no way whatever to apply the
      // better wording. The chip still says it was not the one chosen — the
      // reader is entitled to see what they turned down — and it now offers the
      // one thing they may want from it, which is to make it the note instead.
      // The door does the rest: same passage, same hand, so the note on the
      // strike that is already there is rewritten and no second line appears.
      // NOT CHOSEN, which is a claim about ONE PASSAGE and not about the reply.
      // A chip is a rival of a card only when it is about the same words: the
      // second bot's wording for the passage under discussion, or a `passage:`
      // naming a span that is already struck. A chip that names a DIFFERENT
      // passage is a second change, not a losing alternative, and stays a live
      // offer however many of its siblings have already been taken.
      const mineThread = threads.find(x => x && x.id === threadId);
      const span = s.passage || String((mineThread && mineThread.quote) || '');
      // …and on the same PAGE, because a suggestion aimed at another page of
      // the document is a different change however the words read
      const spanPage = Number(s.page) > 0 ? Number(s.page)
        : Number(mineThread && mineThread.page) || 0;
      const rival = anyBorn && threads.find(t => t && isStruck(t)
        && t.from_thread === threadId && t.quote === span
        && (Number(t.page) || 0) === spanPage);
      const data = `data-target="${esc(threadId)}" data-ts="${esc(ts)}" data-idx="${idx}"`
        + ` data-why="${esc(s.why)}" data-passage="${esc(s.passage || '')}"`
        + ` data-page="${Number(s.page) || 0}"`;
      if (rival) {
        return chipHtml({ kind: 'strikechip', state: 'passed',
          body: `Not chosen — ${esc(s.why)}${named}`,
          actions: `<button class="rebtn" type="button" data-act="strike-yes" ${data}
              title="put this wording on the strikeout instead — the mark stays where it is"
              ${D.strikes.busy ? 'disabled' : ''}>Use this note</button>`,
        });
      }
      return chipHtml({ kind: 'strikechip',
        body: `${s.passage ? 'This wording should come out' : 'This passage should come out'} — ${esc(s.why)}${named}`,
        actions: `<button class="rebtn" type="button" data-act="strike-yes" ${data}
            ${D.strikes.busy ? 'disabled' : ''}>Strike it</button>
          <button class="rebtn no" type="button" data-act="strike-no">No</button>`,
      });
    }

    // "Strike it", confirmed. The discussion is left EXACTLY as it is — this is
    // the reader agreeing with a conclusion, not editing the conversation that
    // reached it — and a new strikeout of theirs arrives on the same passage.
    //
    // WHERE THE READER IS LEFT, which the send-hold contract decides: on the
    // discussion. That is where they are standing, it is what they were reading,
    // and their next act is usually one of two things — keep talking, or delete
    // this thread — both of which happen here. So the discussion is HELD (the
    // spotlight it already had, plus the promise that it stays in view), the new
    // card simply appears in the column with a brief arrival flash, and the chip
    // grows a "view" for whoever does want to go and look. Arriving content
    // never steals the scroll; that is the whole rule, and a card the reader did
    // not ask to be taken to is arriving content however deliberate the click
    // that caused it.
    async function doStrikeFrom(threadId, ts, idx, why, passage, pageNo) {
      const key = String(ts) + '#' + (Number(idx) || 0);
      if (D.strikes.busy) return;
      D.strikes.busy = key;
      holdOn(threadId);      // stay where they are, whatever arrives
      render();
      let r;
      try {
        r = await cb('onStrikeFrom')(threadId, why, ts, Number(idx) || 0, passage || '',
          Number(pageNo) || 0);
      }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.strikes.busy = '';
      if (!r || r.ok === false) {
        note(threadId, (r && r.error) || 'the passage could not be struck through', true);
        return;   // note() renders
      }
      const made = r.thread && r.thread.id;
      if (made) {
        // Which chip is the one that was taken — and, when this confirm
        // REWROTE the note on a strike that already existed, which chip has
        // stopped being it. Session memory is only the faster answer (the
        // record's `from_msg` is the durable one), but a stale entry here would
        // leave two chips both claiming to be the strikeout.
        if (r.updated) {
          for (const k of Object.keys(D.strikes.made)) {
            if (D.strikes.made[k] === made && k !== key) {
              delete D.strikes.made[k];
              delete D.strikes.updated[k];
            }
          }
          D.strikes.updated[key] = true;
        }
        D.strikes.made[key] = made;
        // the arrival affordance, and the whole of it: the new card says it is
        // new for a few seconds and then stops. The red line is already on the
        // passage — content.js repainted from the record before we got here.
        D.strikes.arrived[made] = true;
        setTimeout(() => {
          if (!D.strikes.arrived[made]) return;
          delete D.strikes.arrived[made];
          render();
        }, ARRIVED_MS);
      }
      render();
    }

    // ---- "make a question of this" ----------------------------------------
    //
    // The whole of the reader's involvement, from either door: the card-head ?
    // on a thread, or the chip under a bot's offer. There is no dialog, no
    // format picker and no preview, because the reader was explicit that they
    // do not want to sit editing cards — and because a step that asks them to
    // approve a question they have not been asked yet is a step that would
    // stop this being worth a click.
    //
    // What comes back is a PENDING card: the row exists before the bot has
    // written anything, so a generation that never returns is something the
    // reader can see in the quiz rather than a button that did nothing. The
    // note below says which of the three things happened, and goes away.
    const Q_NOTE_MS = 7000;
    function qnote(text, err) {
      D.questions.note = { text, err: !!err, at: Date.now() };
      const mine = D.questions.note;
      setTimeout(() => {
        if (D.questions.note !== mine) return;
        D.questions.note = null;
        render();
      }, Q_NOTE_MS);
    }
    // The one line the drawer says about a capture, at the top of the column.
    // It is a receipt, not a status: a card is written by an agent turn that
    // may be behind a queue, and a reader who has to WATCH that has been given
    // a job. It says what happened and goes away.
    function qnoteHtml() {
      const n = D.questions.note;
      if (!n) return '';
      return `<div class="qnote${n.err ? ' err' : ''}"><span>${esc(n.text)}</span>
        <button class="qx" type="button" data-act="q-note-x" aria-label="dismiss">✕</button></div>`;
    }

    async function doMakeQuestion(threadId, extra) {
      if (D.questions.busy) return;
      D.questions.busy = threadId || '__sel__';
      render();
      let r;
      try { r = await cb('onMakeQuestion')(threadId, extra || {}); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.questions.busy = '';
      if (!r || r.ok === false) {
        qnote((r && r.error) || 'that question could not be filed', true);
        render();
        return;
      }
      if (extra && extra.from_msg && r.card && r.card.id) D.questions.made[extra.from_msg] = r.card.id;
      // A capture with the agents off is not a failure of the click — the card
      // is on the record either way — so it is reported as what it is.
      qnote(r.queued === false
        ? `filed, but nobody could write it — ${r.reason || 'the agents are off'}`
        : 'a question is being written — it will be in the quiz shortly', r.queued === false);
      render();
    }

    // ---- suggested edits to the post ------------------------------------
    //
    // On a blog source page the bots do not edit the markdown, they PROPOSE:
    // every ```suggest block in a reply is lifted into `msg.suggestions`
    // (suggest.mjs), and this draws the stack. The same idiom as the three
    // chips above — machinery off the words, an offer the reader answers —
    // grown to the size the thing being offered actually is: a before-and-after
    // of a passage cannot live on one line.
    //
    // THE DIFF IS THE REVIEW ENGINE'S, and so is the drawing of it: struck
    // where words left, tinted where they arrived, and where the two sides
    // share nothing recognisable, the honest stacked pair instead of confetti.
    // `wordDiff` and the `.wasnow` markup were already here for track changes;
    // nothing about a suggestion needed a second one.
    //
    // A STACK, NOT A CHIP. A spell-check of a whole post is ten small
    // proposals and they are not alternatives — so they are listed, each
    // answered on its own, with one "Accept all" over the top for the reader
    // who has read them and agrees.
    // A PICTURE swap (both sides a picture and nothing else — usually the bare
    // path line inside a MyST {figure}): the two pictures side by side, old
    // then new, each with its path under it. A word diff of two file names
    // says nothing the reader can judge; the pictures are the change.
    const pictureOnlyOf = s => {
      const A = root.BFPAnchor;
      return A && A.pictureOnly ? A.pictureOnly(s) : null;
    };
    function sgPicturesHtml(cur, prop) {
      const side = (src, cls, lab) => `<figure class="sgpic ${cls}"><span class="wnlab">${lab}</span>`
        + `${richHtml(src)}<figcaption>${esc(pictureOnlyOf(src).src)}</figcaption></figure>`;
      return `<div class="wasnow sgpics" data-pictures="1">${side(cur.trim(), 'was', 'now')}`
        + `<span class="sgarrow" aria-hidden="true">→</span>${side(prop.trim(), 'new', 'proposed')}</div>`;
    }

    function sgDiffHtml(card) {
      const cur = String(card.current || '');
      const prop = String(card.proposed || '');
      if (pictureOnlyOf(cur) && pictureOnlyOf(prop)) return sgPicturesHtml(cur, prop);
      if (!prop.trim()) {
        return `<div class="wasnow" data-deleted="1"><div class="wnstack"><div class="wnrow">`
          + `<span class="wnlab">cut</span><span class="wnval"><del>${richHtml(cur)}</del></span>`
          + `</div></div></div>`;
      }
      const ops = wordDiff(cur, prop);
      if (ops) {
        // each run through richHtml, so a formula in it is typeset and a
        // picture drawn — whole, because the diff never split one
        return `<div class="wasnow"><div class="wndiff">${ops.map(o => o.t === '='
          ? richHtml(o.s) : o.t === '-' ? `<del>${richHtml(o.s)}</del>` : `<ins>${richHtml(o.s)}</ins>`)
          .join(' ')}</div></div>`;
      }
      return `<div class="wasnow" data-stacked="1"><div class="wnstack">`
        + `<div class="wnrow"><span class="wnlab">now</span><span class="wnval">${richHtml(cur)}</span></div>`
        + `<div class="wnrow"><span class="wnlab">proposed</span><span class="wnval">${richHtml(prop)}</span></div>`
        + `</div></div>`;
    }

    function sgCardHtml(card, target, ts) {
      const id = String(card.id || '');
      const busy = D.suggest.busy === id || D.suggest.busy === ts;
      // NOT READABLE: the block never parsed, so there was never anything to
      // apply. Buttonless and quiet, exactly like the strike chip's refusal and
      // for the identical reason — a proposal that simply did not appear is
      // indistinguishable from one that was never made, and the bot's own next
      // sentence would be the only account of it the reader had.
      if (card.state === 'unreadable') {
        return `<div class="sgcard refused"><span class="sgw">A change was proposed here and `
          + `could not be read — ${esc(card.error || 'the block was malformed')}. `
          + `Nothing was changed.</span></div>`;
      }
      const why = card.why ? `<div class="sgwhy">${esc(card.why)}</div>` : '';
      const diff = sgDiffHtml(card);
      // NEEDS MANUAL RESOLUTION: the reader said yes and the apply refused,
      // because the passage had moved or stood in more than one place. The
      // engine this is ported from never guesses at a span and neither does
      // this — so the card says what happened, keeps the proposal visible so
      // the reader can make the change by hand, and the file was not touched.
      if (card.state === 'needs-manual') {
        return `<div class="sgcard manual">${why}${diff}`
          + `<div class="sgnote">Could not be applied — ${esc(card.detail
            || 'the passage could not be found exactly once in the source')}. `
          + `The post is unchanged.</div></div>`;
      }
      if (card.state === 'applied') {
        return `<div class="sgcard done">${why}${diff}`
          + `<div class="sgnote">Applied to the post.</div></div>`;
      }
      if (card.state === 'rejected') {
        return `<div class="sgcard passed">${why}${diff}`
          + `<div class="sgnote">Turned down — the post is unchanged.</div></div>`;
      }
      // previewed on the page, but at the comment's passage rather than its
      // own — said here, once, so the strike is read as "about here"
      const approx = TC.on && TC.approx.indexOf(id) !== -1
        ? `<div class="sgnote" data-approx="1">Shown on the page at the comment's passage; `
          + `the edit is to the source behind it.</div>` : '';
      return `<div class="sgcard" data-sg="${esc(id)}">${why}${diff}${approx}
        <div class="sgacts">
          <button class="rebtn" type="button" data-act="sg-yes" data-target="${esc(target)}"
            data-ts="${esc(ts)}" data-sg="${esc(id)}" ${busy ? 'disabled' : ''}
            title="make this change to the post">Accept</button>
          <button class="rebtn no" type="button" data-act="sg-no" data-target="${esc(target)}"
            data-ts="${esc(ts)}" data-sg="${esc(id)}" ${busy ? 'disabled' : ''}>Reject</button>
        </div>
      </div>`;
    }

    function suggestStackHtml(msg, target) {
      const cards = (msg && msg.suggestions) || [];
      if (!cards.length) return '';
      const ts = String(msg.ts || '');
      const open = cards.filter(c => c && c.state === 'open').length;
      const n = cards.length;
      const busy = D.suggest.busy === ts;
      const head = `<div class="sghead"><span class="sgn">${n} suggested change${
        n === 1 ? '' : 's'}${open && open !== n ? ` · ${open} still open` : ''}</span>${
        open > 1
          ? `<button class="rebtn" type="button" data-act="sg-all" data-target="${esc(target)}"
              data-ts="${esc(ts)}" ${busy ? 'disabled' : ''}
              title="apply them all, top to bottom — it stops if one cannot be placed">Accept all</button>`
          : ''}</div>`;
      const note = D.suggest.note && D.suggest.note.ts === ts
        ? `<div class="sgbeat${D.suggest.note.bad ? ' err' : ''}">${esc(D.suggest.note.text)}</div>`
        : '';
      return `<div class="sgstack">${head}${note}${
        cards.map(c => sgCardHtml(c, target, ts)).join('')}</div>`;
    }

    // One card, answered. No optimistic paint anywhere in here: whether a span
    // can be placed is a question only the companion can answer, and a card
    // that flipped to "applied" in the drawer and then came back needs-manual
    // would be the drawer telling the reader something it does not know.
    async function doSuggest(act, target, ts, id) {
      if (D.suggest.busy) return;
      D.suggest.busy = act === 'sg-all' ? ts : id;
      D.suggest.note = null;
      holdOn(target);          // the reload is coming; stay where they are
      render();
      let r;
      try {
        r = act === 'sg-yes' ? await cb('onSuggestAccept')(target, ts, id)
          : act === 'sg-no' ? await cb('onSuggestReject')(target, ts, id)
            : await cb('onSuggestAcceptAll')(target, ts);
      } catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.suggest.busy = '';
      if (!r || r.ok === false) {
        D.suggest.note = { ts, text: (r && r.error) || 'that could not be done', bad: true };
        render();
        return;
      }
      // The one message worth writing: what a sweep did. A single card says
      // everything it has to say on its own face, and a second line about it
      // would be noise.
      if (act === 'sg-all') {
        const parts = [`${r.applied} applied`];
        if (r.stopped) parts.push(`stopped at one that could not be placed — ${r.stopped.detail || ''}`);
        if (r.left) parts.push(`${r.left} left`);
        D.suggest.note = { ts, text: parts.join(' · '), bad: !!r.stopped };
      } else if (act === 'sg-yes' && r.applied === false) {
        D.suggest.note = { ts, text: 'that one could not be placed — see the card', bad: true };
      }
      render();
    }

    // A bot's own offer, as a chip under its reply — the `strike:` chip
    // exactly, because it is the same shape of thing: machinery lifted off a
    // reply into a one-step confirm. BOTS NEVER FILE; the vault stays empty
    // until the reader presses the button.
    function questionChipHtml(msg, threadId) {
      const q = msg && msg.question;
      if (!q || (!q.why && !q.revises)) return '';
      const ts = String(msg.ts || '');
      if (D.questions.declined.indexOf(ts) >= 0) return '';
      // A REVISION REFUSED AT THE LIFT, and said out loud. The block named a
      // card that is not in the vault, or one belonging to another page, or it
      // would not parse — and the one thing that must never happen is for it
      // to quietly become a SECOND card, which is the failure this whole
      // convention exists to end. So no button, ever, and a sentence saying
      // which of the three it was. The bot is told the same on its next turn
      // here (questions.reviseRefusedBlock).
      if (q.rejected) {
        const why = q.rejected === 'elsewhere'
          ? 'that card belongs to another page, and a question is only revised from the discussion it was made in'
          : q.rejected === 'unparsed'
            ? 'the corrected card could not be read'
            : 'there is no such card in your vault';
        return chipHtml({ kind: 'qchip', state: 'refused',
          body: `Not changed — ${esc(why)}${
            q.revises ? ` (${esc(q.revises)})` : ''}. Nothing was filed either.` });
      }
      // A REVISION OFFERED. Same chip, different verb, and the difference is
      // the whole point: "File it" adds a card, "Revise the card" rewrites the
      // one that is already there and leaves the reader's history with it
      // exactly where it was.
      if (q.revises) {
        if (D.questions.revised[ts]) {
          return chipHtml({ kind: 'qchip', state: 'done', bare: true,
            body: 'Revised — the card keeps its place in the rotation.' });
        }
        return chipHtml({ kind: 'qchip',
          body: `Rewrite the question you already filed — ${esc(q.why || 'a corrected card')}`,
          actions: `<button class="rebtn" type="button" data-act="q-revise"
              data-target="${esc(threadId)}" data-ts="${esc(ts)}"
              title="rewrite that card where it stands — when it next comes back is unchanged"
              ${D.questions.busy ? 'disabled' : ''}>Revise the card</button>
            <button class="rebtn no" type="button" data-act="q-no">No</button>`,
        });
      }
      if (D.questions.made[ts]) {
        return chipHtml({ kind: 'qchip', state: 'done', bare: true,
          body: 'Filed — you will be asked about this.' });
      }
      return chipHtml({ kind: 'qchip',
        body: `Worth remembering — ${esc(q.why)}`,
        actions: `<button class="rebtn" type="button" data-act="q-yes"
            data-target="${esc(threadId)}" data-ts="${esc(ts)}" data-why="${esc(q.why)}"
            ${D.questions.busy ? 'disabled' : ''}>File it</button>
          <button class="rebtn no" type="button" data-act="q-no">No</button>`,
      });
    }

    // "Revise the card", confirmed. Nothing is minted and no bot is summoned:
    // the corrected card is already on the record (the reply the chip sits
    // under), and this is the reader agreeing to it. The one thing the note
    // says out loud is what did NOT change — a reader who has been revising a
    // card for ten minutes wants to know their schedule survived it.
    async function doReviseQuestion(threadId, ts) {
      if (D.questions.busy) return;
      D.questions.busy = ts;
      render();
      let r;
      try { r = await cb('onQuestionRevise')(threadId, ts); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      D.questions.busy = '';
      if (!r || r.ok === false) {
        qnote((r && r.error) || 'that card could not be revised', true);
        render();
        return;
      }
      D.questions.revised[ts] = true;
      qnote('the question was rewritten — when it comes back next is unchanged');
      render();
    }

    // ---- the PDF's own margin, in and out ---------------------------------
    // Both directions are content.js's work (it has the companion and the
    // viewer); this is the button, the wait and the sentence afterwards.
    async function doPdfImport() {
      if (PDF.busy) return;
      PDF.busy = true;
      PDF.err = '';
      render();
      let r;
      try { r = await cb('onPdfImport')(); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      PDF.busy = false;
      if (!r || r.ok === false) {
        PDF.err = (r && r.error) || 'those comments could not be imported';
        render();
        return;
      }
      // the card comes down because the count did: content.js recomputes
      // `pending` from the record it just refetched (setPdfAnnots), and a
      // fully imported file has nothing left to offer
      const n = (r.created || 0) + (r.appended || 0);
      setFootNote('info', n ? `imported ${n} comment${n === 1 ? '' : 's'} from the PDF` : 'those comments were already here');
      render();
    }

    // Writing the copy out. One at a time — the viewer opens a Save dialog on
    // the way through and a second click while the first is still standing
    // would ask for a second dialog over the first one — and never silent: the
    // card above says what is happening, what landed and where, or what went
    // wrong, and the footbar carries the same sentence for whoever reads there.
    async function doExportPdf() {
      if (PDF.out && PDF.out.kind === 'busy') return;
      PDF.out = { kind: 'busy', text: 'Writing the annotated copy…',
                  sub: 'Choose where to save it.' };
      setFootNote('busy', 'writing the PDF…');
      render();
      let r;
      try { r = await cb('onPdfExport')(); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        const err = (r && r.error) || 'the PDF could not be written';
        PDF.out = { kind: 'err', text: 'The annotated copy was not written', sub: err };
        setFootNote('error', err);
      } else if (r.cancelled) {
        // the reader closed the Save dialog: a decision, not a failure, and
        // nothing was written anywhere
        PDF.out = null;
        setFootNote('saved', 'save cancelled — nothing was written');
      } else {
        const skipped = (r.orphaned || 0) + (r.already || 0);
        const n = Number(r.written || 0);
        PDF.out = {
          kind: 'ok',
          text: (r.picked ? 'Saved ' : 'Downloaded ') + (r.name || 'the annotated copy'),
          sub: (n ? `${n} comment${n === 1 ? '' : 's'} written into the file` : '')
            + (skipped ? `${n ? ' · ' : ''}${skipped} could not be placed` : '')
            + (r.picked ? '' : ' — to wherever this browser puts downloads'),
        };
        setFootNote('saved', (r.picked ? 'saved ' : 'downloaded ') + (r.name || 'the annotated copy')
          + (skipped ? ` · ${skipped} not written` : ''));
      }
      render();
      // the good news goes by itself (the footbar's 'saved' note too, by its
      // mode); a failure stays until it is dismissed
      setTimeout(() => {
        if (PDF.out && PDF.out.kind === 'ok') { PDF.out = null; render(); }
      }, 12000);
    }

    // Deleting a page from the library takes its bot session with it. The
    // companion may refuse (a turn is running for that page); that refusal is
    // ordinary traffic and lands under the row it is about, never in a dialog.
    //
    // Deleting the page you are STANDING ON is the case worth being careful
    // with: content.js unpaints its highlights and hands back an empty record,
    // and everything this drawer was holding about the old conversation —
    // streams, status notes, an open confirm — has to go with it, or the next
    // render draws the ghost of a page that no longer exists.
    async function doDeletePage(url) {
      if (!url) return;
      D.pages.confirm = null;
      D.pages.rowErr = null;
      renderPages();
      let r;
      try { r = await cb('onDeletePage')(url); }
      catch (e) { r = { ok: false, error: String((e && e.message) || e) }; }
      if (!r || r.ok === false) {
        D.pages.rowErr = { url, text: (r && r.error) || 'could not delete that page' };
        renderPages();
        return;
      }
      if (D.pages.list) D.pages.list = D.pages.list.filter(p => !sameUrl(p.url, url));
      if (r.current) {
        // every chat of the dead page is over — which also means a send still in
        // flight for it can no longer claim a queue slot (its stamp has moved)
        for (const t of Object.keys(D.turns)) if (t !== LIBRARY_TARGET) moveTurn(t, 'end');
        D.streams = {}; D.notes = {}; D.toolsOpen = {}; D.outbox = {};
        resetMsgWindows(LIBRARY_TARGET);
        if (D.edit && D.edit.target !== LIBRARY_TARGET) moveEdit('leave');
        D.confirm = null; D.focused = null; D.pending = null;
        setFootNote('idle');
      }
      renderPages();
      render();
    }

    // A row click on the page you are already on has nothing to open: it is
    // just the way back to this page's comments.
    async function openPageRow(url) {
      if (!url) return;
      if (isCurrentUrl(url)) {
        D.tab = CAPS.highlights ? 'comments' : 'chat';
        showThreads();
        rememberTab();
        return;
      }
      const r = await cb('onOpenPage')(url);
      if (r && r.ok === false) setFootNote('error', r.error || 'could not open that page');
    }

    // ---- filtering, renaming, tagging -------------------------------------
    // All three are edits to the LIST, not to any conversation, so they repaint
    // the pages pane and nothing else.
    function setFilter(kind, tag) {
      D.pages.kind = KIND_NAME[kind] ? kind : '';
      D.pages.tag = String(tag || '').slice(0, TAG_MAX);
      closeRowEditors(true);
      rememberFilter();
      renderPages();
    }
    const setKindFilter = kind => setFilter(kind === D.pages.kind ? '' : kind, D.pages.tag);
    // clicking the tag you are already filtered to is how you stop filtering by
    // it — the chip is a toggle, in the rail and in a row alike
    const toggleTagFilter = tag =>
      setFilter(D.pages.kind, tag.toLowerCase() === D.pages.tag.toLowerCase() ? '' : tag);

    // THE one function that changes D.pages.row (rowEditMove refuses the
    // illegal moves)
    function moveRowEdit(move, arg) {
      D.pages.row = rowEditMove(D.pages.row, move, arg);
      return D.pages.row;
    }
    function openRowEditor(kind, url) {
      if (!D.owner || !url) return;
      const p = (D.pages.list || []).find(r => sameUrl(r.url, url)) || { url };
      moveRowEdit('open', { kind, url, text: kind === 'rename' ? (p.title || '') : tagSeed(p) });
      D.pages.pick = 0;
      D.pages.rowErr = null;
      renderPages();
      focusRowEditor();
    }
    function closeRowEditors(quiet) {
      const had = rowEditMode(D.pages.row) !== 'none';
      moveRowEdit('close');
      D.pages.pick = 0;
      if (had && !quiet) renderPages();
    }
    const rowInput = () => D.el.pages && D.el.pages.querySelector('.pedit .pinput');
    // the list is refreshed from the companion on every `page` event, so a row
    // that was just renamed is corrected here immediately rather than waiting
    const patchRow = (url, patch) => {
      for (const p of D.pages.list || []) if (sameUrl(p.url, url)) Object.assign(p, patch);
    };

    async function saveRename(url) {
      const el = rowInput();
      if (!el || !url) return;
      const title = el.value.trim();
      closeRowEditors(true);
      const r = await cb('onRenamePage')(url, title);
      if (!r || r.ok === false) {
        D.pages.rowErr = { url, text: (r && r.error) || 'could not rename that page' };
      // the companion answers with the name the row is now shown under —
      // which, when the reader emptied the box, is the page's own name and not
      // the empty string they typed
      } else if (r.title) patchRow(url, { title: r.title });
      renderPages();
      loadPages(true);
    }

    async function saveTags(url) {
      const el = rowInput();
      if (!el || !url) return;
      const tags = el.value.split(',').map(s => s.trim()).filter(Boolean).slice(0, TAGS_MAX);
      closeRowEditors(true);
      const r = await cb('onTagPage')(url, tags);
      if (!r || r.ok === false) {
        D.pages.rowErr = { url, text: (r && r.error) || 'could not tag that page' };
      } else patchRow(url, { tags: (r && r.tags) || tags });
      renderPages();
      loadPages(true);
    }

    // ---- completing a tag --------------------------------------------------
    // The token under the caret is what is completed, against every tag already
    // in use anywhere in the archive — the same shape as the @-menu, over a
    // different vocabulary. Nothing is invented: a tag you have never used is
    // simply typed out, and the menu closes when nothing matches.
    function tagToken(el) {
      const value = String(el.value || '');
      const caret = typeof el.selectionStart === 'number' ? el.selectionStart : value.length;
      const start = value.lastIndexOf(',', caret - 1) + 1;
      let end = value.indexOf(',', caret);
      if (end < 0) end = value.length;
      return { start, end, word: value.slice(start, end).trim() };
    }
    function tagMatches(el) {
      const { word } = tagToken(el);
      const chosen = new Set(el.value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
      const w = word.toLowerCase();
      return knownTags(D.pages.list)
        .filter(t => !chosen.has(t.toLowerCase()) || t.toLowerCase() === w)
        .filter(t => !w || t.toLowerCase().startsWith(w))
        .slice(0, 8);
    }
    function paintTagMenu(el) {
      const menu = el && el.parentNode && el.parentNode.querySelector('.tagmenu');
      if (!menu) return;
      const items = tagMatches(el);
      if (!items.length) { menu.hidden = true; menu.innerHTML = ''; return; }
      if (D.pages.pick >= items.length) D.pages.pick = 0;
      // the options are the tags themselves, so they wear their colors —
      // chips, not menu rows: with an empty token this IS the pick-from-
      // existing palette, and it should look like what clicking it applies
      menu.innerHTML = items.map((t, i) =>
        `<button class="tagopt${i === D.pages.pick ? ' on' : ''}" type="button"
           data-act="tag-pick" data-tag="${esc(t)}" style="--th:${tagHue(t)}">${esc(t)}</button>`).join('');
      menu.hidden = false;
    }
    function completeTag(tag) {
      const el = rowInput();
      if (!el || !tag) return;
      const { start, end } = tagToken(el);
      const before = el.value.slice(0, start).replace(/\s*$/, '');
      const rest = el.value.slice(end).replace(/^\s*,?\s*/, '');
      el.value = (before ? before + (before.endsWith(',') ? ' ' : ', ') : '') + tag + (rest ? ', ' + rest : ', ');
      const caret = el.value.length - (rest ? rest.length + 2 : 0);
      el.focus();
      try { el.setSelectionRange(caret, caret); } catch { /* ignore */ }
      if (rowEditMode(D.pages.row) !== 'none') moveRowEdit('type', { text: el.value });
      D.pages.pick = 0;
      paintTagMenu(el);
    }

    function showPages() {
      mount();
      if (!D.mounted) return D;   // mount() can refuse: no stylesheet, no drawer
      D.view = 'pages';
      paintView();
      if (!D.pages.list) renderPages();
      loadPages(!!D.pages.list);
      loadLibrary();
      return D;
    }

    // The library record, fetched like any page's. `{page:null}` is not an
    // error — it is a library nobody has said anything into yet, and the
    // companion creates it on the first message rather than before.
    async function loadLibrary() {
      if (!canLoadMove(D.library, 'ask')) return;
      loadMove(D.library, 'ask');
      const asked = D.turnClock;
      const r = await cb('onLibrary')();
      if (r && r.ok !== false) {
        D.library.page = (r.page && r.page.url) ? r.page : null;
        loadMove(D.library, 'got');
        // the companion answered: a failure the line still shows no longer stands
        if (D.library.line.tone === 'bad') setLine(D.library, '');
        setTurns(r.turns, asked, 'library');
      } else {
        // the list words its own failure, on its one line
        loadMove(D.library, 'lost', '', null);
        setLine(D.library, (r && r.error) || 'could not reach the companion', 'bad');
      }
      if (D.view === 'pages') renderLibrary();
    }

    async function doLibraryExport() {
      setLine(D.library, 'writing the note…');
      renderLibrary();
      const r = await cb('onExportPage')(LIBRARY_URL, 'all');
      if (r && r.ok !== false) setLine(D.library, 'exported → ' + ((r && r.path) || 'your vault'));
      else setLine(D.library, (r && r.error) || 'export failed', 'bad');
      renderLibrary();
    }

    // Clearing the library IS deleting its page — record, session and all — so
    // it goes through the same confirm and the same endpoint every page row
    // uses. What comes back is an empty library, not a missing one.
    async function doLibraryClear() {
      D.library.confirm = false;
      setLine(D.library, 'clearing…');
      renderLibrary();
      const r = await cb('onDeletePage')(LIBRARY_URL);
      if (!r || r.ok === false) {
        setLine(D.library, (r && r.error) || 'could not clear the library', 'bad');
        renderLibrary();
        return;
      }
      D.library.page = null;
      setLine(D.library, '');
      delete D.outbox[LIBRARY_TARGET];
      delete D.notes[LIBRARY_TARGET];
      moveTurn(LIBRARY_TARGET, 'end');
      moveMsgWindow(LIBRARY_TARGET, 'reset');
      if (D.edit && D.edit.target === LIBRARY_TARGET) moveEdit('leave');
      renderLibrary();
    }
    function showThreads() {
      mount();
      if (!D.mounted) return D;   // mount() can refuse: no stylesheet, no drawer
      D.view = 'threads'; paintTabs(); return D;
    }
    // live: `page` events land here while the list is up, and nowhere else
    function refreshPages() { if (D.view === 'pages') loadPages(true); return D; }

    const cssq = s => String(s).replace(/["\\]/g, '\\$&');

    // ---- public surface -------------------------------------------------
    function open(tab) {
      mount();
      // mount() can now REFUSE — there is no stylesheet to be had, so there is
      // no drawer. Everything below reads D.el, which is empty in that case.
      if (!D.mounted) return D;
      // can the companion turn speech into text? asked at every opening, so a
      // model installed since shows its mic without a reload
      micStatus();
      // …and which models are on offer, for the same reason: the remembered
      // list is otherwise refreshed only when a bot answers. (The model menu
      // asks again whenever it is opened — openModels.)
      if (!D.opened) refreshModels();
      // …and whether this page is a Blygger post: once per page, the first
      // time the drawer is opened on it (askBlyg does nothing after that)
      askBlyg();
      // …and whether a Publish-as-blyg run is under way (a reload, another tab): offered, never forced
      askPub();
      // a caller that asks for Comments on a page that cannot have any (the
      // boot path asks for the remembered tab, which may be stale) gets chat
      if (tab === 'comments' && !CAPS.highlights) tab = 'chat';
      // THE PANEL AND A BUBBLE ARE NEVER BOTH UP. One rule, in the one place
      // every opening goes through, so there is no route — a highlight click,
      // the toolbar, a keyboard shortcut, the bubble's own "open in panel" —
      // that can leave a card floating over the article beside the drawer.
      // (A new comment still being written moves INTO the panel rather than
      // being thrown away: its card is drawn there from the same D.pending.)
      hideAllBubbles(true);
      // being taken to another pane is the reader doing something else: the
      // held card is not even on screen there, and coming back should be a
      // fresh arrival rather than a spotlight they had forgotten about
      if (tab && tab !== 'comments') holdOff();
      // being asked for a specific tab (a highlight click, a new comment) is
      // always about THIS page — leave the pages library if it is up
      if (tab) { D.tab = tab; D.view = 'threads'; paintTabs(); rememberTab(); }
      // REOPENED: every conversation — both chats and every thread — goes
      // back to its newest stretch. Only a window the reader had widened
      // changes what is drawn, and only then is the panel redrawn (and the
      // page chat, if it was one of them, landed at its newest message).
      if (!D.opened) {
        const wide = resetMsgWindows();
        if (wide.length) { render(); if (wide.indexOf(PAGE_TARGET) !== -1) D.land = PAGE_TARGET; }
      }
      landPending();
      D.opened = true;
      // one frame so the CSS transition actually runs on first open
      requestAnimationFrame(() => { D.el.panel.classList.add('open'); pushPage(true); });
      pushPage(true);
      return D;
    }
    function close() {
      if (!D.mounted) return D;
      holdOff();
      D.opened = false;
      D.el.panel.classList.remove('open');
      pushPage(false);
      closeModels();
      if (D.pending) cancelNew();
      focus(null);
      cb('onClose')();
      return D;
    }
    function toggle() { return D.opened ? close() : open(); }

    function cancelNew() {
      D.pending = null;
      if (D.focused === '__new__') D.focused = null;   // spotlight lifts with the card
      delete D.drafts['__new__'];
      delete D.notes['__new__'];
      delete D.dict['__new__'];
      // a comment that failed to save goes with the card it was written on —
      // there is no anchor left to retry it against
      delete D.outbox['__new__'];
      cb('onCancelNew')();
      render();
    }

    // `opts` is how a KEY opens the composer rather than the pill (content.js,
    // the PDF hotkeys): `route` picks the pill row's route before the card is
    // drawn ('all' for "talk to the agents", nothing for a note), and
    // `dictate` turns the microphone on once the box is there, so the reader
    // speaks the note instead of typing it. Both are no-ops from the pill.
    function beginNew(anchor, opts) {
      mount();
      if (!D.mounted) return D;   // mount() can refuse: no stylesheet, no drawer
      if (!CAPS.highlights) return D;   // nothing can be anchored here
      if (standDown()) return D;        // …and no new threads on a review page
      const o = opts || {};
      // the route is a field on the draft, read by render(): set before it
      if (o.route) D.routes['__new__'] = chatRoute('__new__', o.route);
      else delete D.routes['__new__'];
      // …and the microphone is started after it, by the same tap that would
      // have started it: idle only, and only when the companion can transcribe
      const dictate = () => {
        if (!o.dictate) return;
        // still the same new comment by the time the answer is in: a second
        // selection meanwhile has its own beginNew, and its own dictate
        const go = () => { if (MIC.mode === 'idle' && D.pending === anchor) micTap('__new__'); };
        const known = () => MIC.avail === 'ready' || MIC.avail === 'missing';
        if (known()) go(); else Promise.resolve(micStatus()).then(() => { if (known()) go(); }, () => {});
      };
      // WHERE THE READER HAS ASKED FOR BUBBLES, a new comment starts in one
      // too — beside the passage it is about, with the panel left shut. The
      // reader's words: "I like the little popup… can we also START chats with
      // this kind of popup bubble instead of loading the side panel?" Same
      // pending anchor, same composer, same Send, same endpoint: the only thing
      // that differs is where the composer is drawn. With the panel already
      // open the panel is where the reader is working, so it is used as before.
      if (bubblesOn() && !D.opened) {
        // a second selection while one new comment is still unsent replaces
        // it, exactly as it does in the panel — content.js has already moved
        // the provisional paint, so the old bubble goes without a cancel
        if (isBubbleOpen(NEW_ID)) hideBubble(NEW_ID, true);
        // …and its place is chosen afresh: the offset was from the OLD passage
        delete B.off[NEW_ID]; moveBubbleHow(NEW_ID, 'forget');
        D.pending = anchor;
        showBubble(NEW_ID);
        dictate();
        return D;
      }
      D.pending = anchor;
      // the composer arrives already under the spotlight: the box being
      // filled in is "the" card, everything else recedes until send or cancel
      D.focused = '__new__';
      D.tab = 'comments';
      paintTabs();
      open('comments');
      render();
      const ta = D.shadow.querySelector('.card.pending textarea');
      if (ta) { ta.focus(); D.el.comments.scrollTop = 0; }
      dictate();
      return D;
    }

    function setPage(page) {
      const was = (D.page && D.page.url) ? String(D.page.url) : '';
      const wasSid = (D.page && D.page.session_id) || '';
      D.page = page || null;
      // the Comments pill belongs to the page it was chosen on: a new page opens
      // on All, then on whatever the reader last chose for THAT page
      if (was !== (page && page.url ? String(page.url) : '')) {
        setCommentPill('all', 'restore');
        releaseHolds();
        restorePill();
      }
      // The page record is the authority on where this page is filed, and it
      // arrives on every refresh — so the ticks in the picker and the "filed
      // in X" on a bot's chip stay right without a second request. `declined`
      // is a view state and goes with the page.
      D.projects.filed = (page && Array.isArray(page.projects)) ? page.projects : [];
      D.projects.declined = [];
      // What a search on the LAST page found is nothing to do with this one,
      // and neither is which of its offers were waved away. What is ATTACHED
      // is not touched: it lives on the record that was just handed in.
      //
      // ONLY ON A CHANGE OF PAGE. setPage is also how a refresh lands — and
      // attaching one of five offers refetches the record — so clearing on
      // every call would throw the other four away the moment the reader took
      // the first.
      if (was !== (page && page.url ? String(page.url) : '')) {
        D.lasso = { ...D.lasso, target: '', query: '', results: [], head: '', err: '',
                    busy: '', searching: '', declined: [], done: '' };
      }
      // a different page is a different chat: it opens at its newest message
      if (was !== (page && page.url ? String(page.url) : '')) D.land = PAGE_TARGET;
      // …and its windows start again from the newest stretch (the library's,
      // which is not this page's, excepted); a different council chat on the
      // same page resets the page chat's
      if (was !== (page && page.url ? String(page.url) : '')) {
        resetMsgWindows(LIBRARY_TARGET);
        // an edit open on the page that was left goes with it
        if (D.edit && D.edit.target !== LIBRARY_TARGET) moveEdit('leave');
      }
      else if (wasSid !== ((page && page.session_id) || '')) moveMsgWindow(PAGE_TARGET, 'reset');
      if (D.mounted) {
        const title = (page && page.title) || document.title || '—';
        D.el.title.textContent = title;
        D.el.title.title = title;
        D.el.site.textContent = (page && page.site) || opts.hostname || '';
        paintProject();
        paintSource();
        paintFiled();
      }
      blygFromPage(page);
      blygAskIfOpen();
      // the document is on the companion now: ask what its notes are (once; a send asks again where it matters)
      if (docNotes && page && docNotes.state === 'idle') docNotes.load();
      render();
      landPending();
      return D;
    }

    // ---- the council project behind this page ---------------------------
    // The header's second line, and the only thing about a project artifact
    // that is visible before the reader touches anything: this file is not
    // loose on the disk, it belongs to a project, and the drawer says which.
    //
    // …and, for a page of the reader's own site or project in scope (a book
    // chapter, a post, a file of a folder `botference site` registered), the
    // FOLDER it belongs to — the one the bots may write in — beside
    // "localhost · connected", so the reader can see which project this tab
    // is in before they type a word. Same span, same place: a page is never
    // both a council artifact and a site page.
    function paintProject() {
      if (!D.mounted || !D.el.proj) return;
      const p = D.project;
      const b = D.blog;
      if (!p && b && b.root && b.source_path && rootAnswer(b) !== 'no') {
        const folder = String(b.root).replace(/[\\/]+$/, '').split(/[\\/]/).pop();
        D.el.proj.hidden = false;
        D.el.proj.textContent = folder;
        D.el.proj.title = b.root + (isYes(b) ? '' : ' — not yet confirmed as yours');
        D.el.proj.classList.toggle('unconfirmed', !isYes(b));
        return;
      }
      D.el.proj.hidden = !p;
      if (!p) return;
      const name = p.project_title || p.project_id || '';
      D.el.proj.textContent = 'part of project ' + name;
      D.el.proj.title = p.path || p.rel || '';
      D.el.proj.classList.toggle('unconfirmed', !isYes(p));
    }

    // …and the line for the pages that came the OTHER way. A project artifact
    // the bots made out of a page the reader had marked up carries the source
    // in its own <head> (`bfp-source`), the extension reports it on every
    // visit, and this is the way back to the thing it was made from. One line,
    // no explanation: the reader knows what they asked for.
    function paintSource() {
      const el = D.el && D.el.madefrom;
      if (!D.mounted || !el) return;
      const s = (D.page && D.page.source) || null;
      el.hidden = !(s && s.url);
      if (el.hidden) return;
      const name = s.title || s.url;
      // a `bfp-pdf://` source is a PDF on this machine, keyed by its bytes:
      // there is no address a tab can open, so the line says what it was made
      // from and stops there rather than offering a link that goes nowhere
      const linkable = /^(https?|file):/i.test(s.url);
      el.innerHTML = 'made from ' + (linkable
        ? `<a href="${esc(s.url)}" target="_blank" rel="noopener">${esc(name)}</a>`
        : `<b>${esc(name)}</b>`);
      el.title = s.url;
    }

    // ---- is this page a Blygger post? ---------------------------------------
    // The modes are config.js BLYG_MODES, shared with the companion; this
    // drawer keeps the page's in ONE field, D.blyg.mode, and blygSet is the
    // only thing that changes it — refusing (false) any move config.js's
    // table does not allow, so a late answer for a page the tab has left
    // cannot overwrite the page it is on now.
    //
    // It asks ONCE per page: the first opening of the drawer on a page finds
    // 'unknown' and moves to 'checking'; every later opening finds something
    // else and does nothing. The companion answers within its own time limit;
    // if it is still asking when it replies, the answer arrives later on the
    // page record (setPage → blygFromPage).
    //
    // What it shows is deliberately quiet: one grey line in the header, and
    // only for a post (mode 'blyg'). Every other mode shows exactly what the
    // drawer always showed.
    function blygSet(next, info, forUrl) {
      if (!CFG || !CFG.canBlygMove(D.blyg.mode, next)) return false;
      const url = forUrl || ((D.page && D.page.url) ? String(D.page.url) : '');
      D.blyg = { mode: next, url: next === 'unknown' ? '' : (next === 'checking' ? url : (D.blyg.url || url)),
        since: next === 'checking' ? new Date().toISOString() : D.blyg.since,
        info: (next === 'blyg' || next === 'blyg-site') ? (info || null) : null };
      paintBlyg();
      return true;
    }
    async function askBlyg() {
      const url = (D.page && D.page.url) ? String(D.page.url) : '';
      if (!url || isLibraryUrl(url) || D.blyg.mode !== 'unknown') return;
      if (!blygSet('checking', null, url)) return;
      let r = null;
      try { r = await cb('onBlygCheck')(); } catch (_) { r = null; }
      // the tab moved to another page meanwhile: this answer is not for it
      if (D.blyg.url !== url || D.blyg.mode !== 'checking') return;
      if (!r || r.ok === false || CFG.BLYG_MODES.indexOf(r.status) === -1) { blygSet('check-failed'); return; }
      if (r.status === 'checking') return;
      blygSet(r.status, r);
    }
    // The page record carries the companion's last answer (page.blyg). It
    // moves the mode only while this drawer is waiting for one, and only an
    // answer given since the asking began; a different page starts over.
    function blygFromPage(page) {
      const url = (page && page.url) ? String(page.url) : '';
      if (D.blyg.url && url !== D.blyg.url) { blygSet('unknown'); return; }
      const b = page && page.blyg;
      if (D.blyg.mode !== 'checking' || !b || CFG.BLYG_SETTLED.indexOf(b.status) === -1) return;
      if (String(b.checked || '') < D.blyg.since) return;
      blygSet(b.status, b);
    }
    // (a drawer already open when its page arrives, or moves to another page,
    // asks then — still once per page)
    function blygAskIfOpen() { if (D.opened && D.blyg.mode === 'unknown') askBlyg(); }
    // the words for the header line, and its tooltip
    function blygLine(info) {
      const i = (info && info.item) || {};
      const v = Number(i.version) > 0 ? 'v' + Number(i.version) : '';
      return {
        text: ['blyg', v + (i.pinned ? ' pinned' : ''), i.author || ''].filter(Boolean).join(' · '),
        title: 'A Blygger post' + (i.source ? ' on “' + i.source + '”' : '')
          + (i.author ? ' by ' + i.author : '') + (v ? ', version ' + i.version : '')
          + (i.pinned ? ' (pinned: its author promises this version stays online)' : '')
          + '. Highlights made here record this version, and the export quotes them by reference.',
      };
    }
    function paintBlyg() {
      const el = D.el && D.el.blyg;
      if (!D.mounted || !el) return;
      el.hidden = D.blyg.mode !== 'blyg';
      if (el.hidden) { el.textContent = ''; el.removeAttribute('title'); return; }
      const line = blygLine(D.blyg.info);
      el.textContent = line.text;
      el.title = line.title;
    }

    // content.js learned about the project after the drawer was made, or
    // another tab answered the confirmation and the broadcast landed here.
    function setProject(project) {
      D.project = project || null;
      paintProject();
      render();
      return D;
    }

    // content.js asked /blog-page (on every page load where the drawer is up)
    // and this is the answer: the markdown source behind a locally-served page
    // of the reader's own site, or null for every other page there is.
    function setBlog(blog) { D.blog = blog || null; paintProject(); render(); return D; }
    // …and which repo the confirmation is about, for the callback that asks.
    function blogRoot() { return (D.blog && D.blog.root) || ''; }

    function setOrphans(map) { D.orphans = map || {}; render(); return D; }
    // content.js asked /round on wake (or after a socket came back) and this
    // is the answer — the same payload the broadcast carries, so a tab that
    // opened mid-round paints the strip right on its FIRST paint instead of
    // staying blank until the next turn boundary.
    function setRound(round) { D.round = round || null; paintRound(); return D; }
    // The export mode this browser used last (content.js reads it out of
    // extension storage on wake). Only preselects a row and labels the pages
    // list's own crystals — nothing exports because of it.
    function setExportMode(mode) {
      const m = mode === 'comments' ? 'comments' : 'all';
      if (m === D.exportMode) return D;
      D.exportMode = m;
      if (popIs('export')) paintExportPick();
      if (D.view === 'pages') renderPages();
      return D;
    }
    // Whether this browser is the OWNER of this companion — the companion's own
    // answer (GET /whoami), asked once by content.js. It gates the archive's
    // editing affordances: renaming a page and tagging it are the owner's, and
    // a guest never sees either control (nor could they use it — the routes are
    // owner-only). False until the answer arrives, which is the safe direction.
    function setOwner(on) {
      const v = !!on;
      if (v === D.owner) return D;
      D.owner = v;
      if (!v) closeRowEditors(true);
      // filing a page under a council project is the OWNER's act — the route
      // is owner-only, and a guest is not shown a control they cannot use
      if (!v) closeProjPick();
      paintFiled();
      // the vault is the owner's own memory: the door appears with the answer,
      // and the count behind it is asked for at the same moment
      paintQuiz();
      if (v) refreshDue();
      if (D.view === 'pages') renderPages();
      return D;
    }
    // Who this browser is on this companion. Arrives asynchronously (the
    // background asks storage, and /health on a local companion), so it can
    // land after the first render — hence a setter and a re-render rather than
    // a constructor option. It decides which messages offer the ✎ and what
    // colour the composer's own card is.
    function setAuthor(name) {
      const n = String(name == null ? '' : name).trim();
      if (!n || n === D.author) return D;
      D.author = n;
      render();
      return D;
    }
    // '' clears it — a later turn that DID read the page must not leave the
    // warning standing behind it
    function setWarning(text) {
      const t = String(text == null ? '' : text);
      if (D.warn === t) return D;
      D.warn = t;
      render();
      return D;
    }
    // THE one function that changes D.conn: a move from config.js's
    // CONN_MOVES ('retry' | 'reach' | 'fail' | 'unload'; true and false are
    // shorthand for reach and fail). A move the current mode does not allow —
    // an answer arriving after the extension was reloaded, say — is refused:
    // nothing changes and it answers false.
    function setConn(move) {
      const m = move === true ? 'reach' : move === false ? 'fail' : move;
      if (!CFG.canConnMove(D.conn, m)) return false;
      const was = D.conn;
      D.conn = CFG.connMove(was, m);
      // a turn under way can no longer be vouched for; the next record that
      // arrives says what became of it (setTurns)
      if (D.conn === 'offline' || D.conn === 'reload' || D.conn === 'signin') loseTurns();
      // …and the library's own record is only read while it is open
      if (D.conn === 'connected' && was !== 'connected' && turnOf(LIBRARY_TARGET) === 'lost' && D.view === 'pages') loadLibrary();
      if (D.mounted) {
        paintConn();
        if (was !== D.conn) render();   // the offline notice lives in the panes
      }
      return true;
    }
    // A request ran out of time (text), or a later one was answered (null).
    function noteTimeout(text) {
      const t = text ? String(text) : '';
      if (D.timeout === t) return D;
      D.timeout = t;
      if (D.mounted) render();
      return D;
    }
    // Retry, pressed: 'connecting…' while content.js tries the socket and the
    // page again, which then says reach or fail
    function reconnect() {
      setConn('retry');
      return cb('onReconnect')();
    }
    function setTheme(t) { if (D.host) { if (t) D.host.setAttribute('data-theme', t); else D.host.removeAttribute('data-theme'); } return D; }

    function showSel(x, y) {
      mount();
      if (!D.mounted) return D;   // mount() can refuse: no stylesheet, no drawer
      if (!CAPS.highlights) return D;   // no pill where nothing can be marked
      if (standDown()) return D;        // …nor beside the page's own pill
      const b = D.el.selpill;
      b.style.left = Math.max(8, Math.min(x, window.innerWidth - 110)) + 'px';
      b.style.top = Math.max(8, Math.min(y, window.innerHeight - 40)) + 'px';
      b.classList.add('on');
      // …and on each tool inside it, so anything that has ever asked the
      // BUTTON whether the pill is up still gets the right answer
      for (const t of b.querySelectorAll('.selbtn')) t.classList.add('on');
      return D;
    }
    function hideSel() {
      if (!D.mounted) return D;
      D.el.selpill.classList.remove('on');
      for (const t of D.el.selpill.querySelectorAll('.selbtn')) t.classList.remove('on');
      return D;
    }

    // ---- two markings, one spot on the page --------------------------------
    // THE REPORT. The reader discusses a passage, resolves the thread, then
    // strikes the passage through themselves. The red line is painted over the
    // highlight, so a click on those words could only ever open the strike:
    // the settled conversation underneath was there on the page and yet
    // unreachable from it.
    //
    // So where marks genuinely overlap AT THE POINT CLICKED (anchor.js's
    // marksAtPoint decides that, from the paint, not from what the quotes have
    // in common) the reader is asked which one they meant. One row per marking,
    // nearest-fitting first, each saying what it IS — "strikeout — suggested
    // deletion", "comment — “…” · resolved" — because the reader is choosing
    // between two things they can both see and neither of which has a name.
    //
    // A single mark is not a choice and never opens this: that click is
    // byte-for-byte the one it has always been.
    const PICK_NOTE_MAX = 52;
    // The first thing anybody actually WROTE in the thread — a bot's answer
    // included, because a thread whose only words are a bot's is still best
    // named by them. A strikeout filed in silence has no note at all, and says
    // what it is instead.
    function pickNote(t) {
      for (const m of ((t && t.msgs) || [])) {
        const s = String((m && m.text) || '').trim().replace(/\s+/g, ' ');
        if (s) return s.length > PICK_NOTE_MAX ? s.slice(0, PICK_NOTE_MAX - 1) + '…' : s;
      }
      return '';
    }
    function pickRow(t) {
      const struck = isStruck(t);
      const kind = struck ? 'strikeout' : 'comment';
      const note = pickNote(t);
      const what = note ? '“' + note + '”' : (struck ? 'suggested deletion' : 'no note yet');
      const state = isResolved(t) ? 'resolved' : isAddressed(t) ? 'ready for review' : '';
      // which paint this marking wears on the page, so the row can carry a
      // swatch of it: the strike's red rule, or the highlight's own stage
      const paint = struck ? 'strike'
        : isResolved(t) ? 'done' : isAddressed(t) ? 'ready' : 'open';
      // …and WHERE it is, which is the whole reason two rows can otherwise be
      // the same row: the same phrase commented in two places under two
      // headings produces two markings whose kind, note and state all match.
      return { kind, what, state, struck, paint, where: whereText(t) };
    }
    // ═══ BUBBLES: the comment beside its highlight ════════════════════════
    //
    // WHAT THIS IS. An alternate way to read a comment, off by default. With
    // it on and the panel SHUT, clicking a highlight opens a small card beside
    // the mark, joined to it by a drawn line — the thread, a stack of cards,
    // and one line to reply in. Clicking the same highlight again puts it
    // away. The panel is still the drawer, still where everything else lives,
    // and with the switch at 'panel' not one byte of this runs.
    //
    // WHY IT IS NOT A SECOND DRAWER. Every part of it is the drawer's: the
    // same markdown renderer, the same composer markup (so the @-menu and the
    // Note · Claude · Codex · All pills are the ones the panel has, not copies
    // of them), the same drafts, the same address memory, the same stream
    // blocks. The bubble is a second PLACE those things are drawn, which is
    // why it lives in the drawer's own shadow root rather than in a widget of
    // its own: every delegated listener in wireEvents already covers it.
    //
    // THE STACK. Past three cards the earlier ones stop being drawn and become
    // a lip of stacked edges with a count on it — a thread of nine messages
    // has no business being twelve inches tall over somebody's article. The
    // lip is a button: it fans them open, and closes them again. It sits at
    // the FOOT, under the newest card and over the reply box, in the same
    // place open or shut, and it does not scroll with the cards: the reader
    // is at the bottom of a thread far more often than at its top, and reads
    // a fanned stack backwards, upwards from the newest card.
    //
    // WHERE IT SITS. Under the mark if there is room, over it if there is not,
    // never off the glass, and re-measured on every scroll and resize — the
    // mark's own client rect is the only input, which is what makes a PDF work
    // without a word of PDF code in here: a mark painted into a page canvas's
    // text layer reports its position in the same viewport coordinates as a
    // mark in an article does.
    //
    // …and wherever the reader PUTS it, and AS MANY AS THEY LIKE. The header
    // is a handle and the bottom-right corner is a size grip; both are
    // remembered per thread for the session. Opening a second bubble leaves
    // the first where it is, because the reader asked for exactly that: "it
    // would be nice if I could have them all open as popups instead of just
    // one at a time — this helps me focus on a region of the chat while seeing
    // the aggregate in the side panel."
    //
    // ANCHORED TO THE PAGE, NOT TO THE GLASS. A bubble's place is an offset
    // from its MARK, so it travels with the words: scroll the highlight out of
    // view and its bubble goes with it, scroll back and it is exactly where it
    // was left relative to the text. Nothing is clamped into view afterwards —
    // a bubble held on screen while its passage was three screens away would
    // be a card about nothing. The two exceptions are the two moments the
    // reader is looking at it: the FIRST placement, which picks a visible spot,
    // and an active DRAG, where the pointer decides and a pointer is on the
    // glass. (Implementation: position:fixed re-placed from the mark's live
    // client rect on every scroll, which is document-space arithmetic done in
    // viewport coordinates — and is why a PDF needs no code of its own here.)
    const B = {
      open: [],      // thread ids, OLDEST FIRST: the z-order, and the cap
      el: {},        // threadId -> its .bubble element, while it is open
      off: {},       // threadId -> {dx, dy} from the mark — survives a close
      how: {},       // threadId -> who places it, and its stack open or shut:
                     // ONE value (BUB_PLACES, BUB_STACKS), changed only by
                     // moveBubbleHow. A place we chose may be re-chosen when
                     // the bubble changes size, a place they chose may not
      size: {},      // threadId -> {w, h} the reader dragged it to — survives a close
      conn: {},      // threadId -> {x1,y1,x2,y2} the connector's ends, as last drawn
      note: {},      // threadId -> a brief line in its header ("oldest closed")
      ro: {},        // threadId -> a ResizeObserver on its box (see makeBubbleEl)
      retry: {},     // threadId -> how many times we have waited for its paint
      drag: null,    // {id, mode:'move'|'size', …} while a gesture is in flight
      wired: false,
    };
    const BUB_PAD = 8;              // never nearer the edge of the glass than this
    const BUB_GAP = 10;             // …nor nearer the mark
    const BUB_SQUASH_AT = 3;        // cards on screen before the stack squashes
    const BUB_ARROW = 7;            // the head's length, in px
    const BUB_MAX = 12;             // open bubbles before the oldest gives way
    const BUB_NUDGE = 24;           // the diagonal step when every side is taken
    const BUB_MIN_W = 240, BUB_MIN_H = 160;
    const BUB_NOTE_MS = 3200;
    const SVGNS = 'http://www.w3.org/2000/svg';
    const bclamp = (lo, v, hi) => Math.max(lo, Math.min(v, hi));
    const r1 = n => Math.round(n * 10) / 10;

    const bubbleEl = id => (id && B.el[id]) || null;
    // THE one function that changes B.how (bubbleHowMove refuses the illegal
    // moves)
    function moveBubbleHow(id, move) {
      const h = bubbleHowMove(B.how[id], move);
      if (h) B.how[id] = h; else delete B.how[id];
      return bubHow(h);
    }
    const bubPlace = id => bubHow(B.how[id]).place;
    const bubFanned = id => bubHow(B.how[id]).stack === 'open';
    // THE ONE BUBBLE THAT IS NOT A THREAD YET. A new comment started from a
    // selection has a passage and a composer but no id until the companion
    // mints one; it goes by the same '__new__' the panel's pending card does,
    // its paint is content.js's provisional mark under that same name, and the
    // moment the thread exists the bubble is re-keyed onto it (rekeyBubble).
    const NEW_ID = '__new__';
    // What a bubble is ABOUT: the thread, or — for the new one — the pending
    // anchor dressed as a thread with nothing in it yet.
    function bubbleThread(id) {
      if (id !== NEW_ID) return threadById(id);
      return D.pending ? { id: NEW_ID, quote: D.pending.quote || '', msgs: [], mark: D.pending.mark } : null;
    }
    const isBubbleOpen = id => !!bubbleEl(id);
    // "is ANY bubble up" — content.js's Esc and click paths ask this, and the
    // panel's own rules ask it. There is no "the" bubble any more.
    const bubbleOpen = () => B.open.length > 0;
    const frontBubble = () => B.open[B.open.length - 1] || '';

    // ---- where the mark IS -----------------------------------------------
    // Every rectangle the paint occupies, in viewport coordinates. A mark that
    // wrapped over three lines is three rectangles and stays three: the line
    // is drawn to whichever of them is nearest the bubble, never to the middle
    // of a box spanning all three — which on a wrapped quote is a point over
    // text belonging to nobody.
    function markRects(id) {
      if (typeof document === 'undefined' || !id) return [];
      const q = cssq(id);
      let els;
      try {
        els = document.querySelectorAll(
          'mark.bfp-hl[data-bfp="' + q + '"], del.bfp-was[data-bfp="' + q + '"]');
      } catch (_) { return []; }
      const out = [];
      for (const el of els) {
        for (const r of el.getClientRects()) if (r.width > 0 || r.height > 0) out.push(r);
      }
      return out;
    }
    function unionRect(rs) {
      if (!rs.length) return null;
      let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      for (const q of rs) {
        l = Math.min(l, q.left); t = Math.min(t, q.top);
        r = Math.max(r, q.right); b = Math.max(b, q.bottom);
      }
      return { left: l, top: t, right: r, bottom: b,
               width: r - l, height: b - t, cx: (l + r) / 2, cy: (t + b) / 2 };
    }
    const nearestOn = (rect, px, py) => ({
      x: bclamp(rect.left, px, rect.right), y: bclamp(rect.top, py, rect.bottom) });
    const overlaps = (a, b) => a.left < b.right && b.left < a.right
      && a.top < b.bottom && b.top < a.bottom;

    // ---- the cards --------------------------------------------------------
    // One message, one card. Most of the panel's affordances are deliberately
    // not here: the ▸more fold, the file/strike/question/lasso chips and the
    // suggestion stack are all work you do at a desk, and this is a card
    // floating over the paragraph you are reading. The message's own three
    // controls DO come along (msgActsHtml, the panel's own): ⧉ copy, and on
    // the reader's own messages ✎ edit and ✕ delete. Edit is the one readers
    // reach for to add a forgotten @claude/@codex/@all — saving re-sends, so
    // the bots answer — and that has to work from wherever the message is.
    // …and a bot's PROPOSED EDITS (msg.suggestions, on a blog source page)
    // come along whole: the panel's own stack (suggestStackHtml), its
    // Accept / Reject wired to the same doSuggest, so a change can be
    // approved from the bubble beside the passage it changes.
    function bubbleCardHtml(target, r) {
      const bot = isBot(r.author);
      const mine = !bot && sameAuthor(r.author);
      const who = agentOf(r.author);
      const text = String(r.text == null ? '' : r.text);
      const body = isEditOf(D.edit, target, r) ? editBoxHtml(D.edit)
        : gapAware(target, r, bot) ? gapAware(target, r, bot)
        : text.trim()
        ? `<div class="ctext md" data-md="${esc(mdSlot(stripMore(text)))}"></div>`
        : `<div class="ctext wordless">the passage was struck through, with no note</div>`;
      const acts = msgActsHtml(target, r, mine, mine);
      return `<div class="reply bcard${bot ? ' bot' : ''}${who ? ' ' + who : ''}${mine ? ' mine' : ''}"
        data-ts="${esc(r.ts)}" data-author="${esc(r.author)}" style="--author:${speakerColor(r.author)}">
        <span class="who"><span class="author">${esc(r.author)}</span>${
          bot ? '<span class="badge bot-badge">bot reply</span>' : ''}${
          r.edited ? '<span class="edited">(edited)</span>' : ''}<span class="when">${esc(when(r.ts))}</span>${acts}</span>
        ${body}${checkStampHtml(r)}${suggestStackHtml(r, target)}</div>`;
    }

    // The lip: what a squashed stack shows instead of the messages behind the
    // newest one. Three slivers at most — the picture is "there are more of
    // these", and a fourth sliver does not say it any better — and the count,
    // which is the exact number. It hangs UNDER the newest card, so the
    // slivers are the bottom edges of the cards behind it.
    function bubbleFanHtml(target, open, hidden) {
      // nearest first, so the widest and most solid edge is the one right
      // under the card that is sitting on top of them, and each one further
      // down is narrower and fainter, as a deck seen from above recedes
      const edges = open ? '' : `<span class="bedges" aria-hidden="true">`
        + [2, 1, 0].slice(0, Math.max(1, Math.min(3, hidden)))
          .map(i => `<span class="bedge e${i}"></span>`).join('')
        + `</span>`;
      return `<button class="bfan${open ? ' open' : ''}" type="button" data-act="bubble-fan"
        data-target="${esc(target)}" aria-expanded="${open ? 'true' : 'false'}"
        title="${open ? 'stack the earlier messages back up' : 'fan the earlier messages open'}"
        >${edges}<span class="bfanc">${open ? '− stack up' : '+' + hidden}</span></button>`;
    }

    // The sidebar glyph on the header's "open in panel" button: a page with a
    // column down its right-hand side, which is exactly what pressing it does.
    const PANEL_SVG = `<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
      <rect x="2" y="3" width="12" height="10" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"></rect>
      <path d="M10.2 3.4v9.2" fill="none" stroke="currentColor" stroke-width="1.4"></path>
    </svg>`;
    // …and the corner grip, which is the diagonal every resizable window in
    // every operating system wears
    const SIZE_SVG = `<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
      <path d="M11 4.5 4.5 11M11 8.2 8.2 11" fill="none" stroke="currentColor"
        stroke-width="1.3" stroke-linecap="round"></path>
    </svg>`;

    // ---- one bubble's element --------------------------------------------
    // Made on demand and appended to the shadow root. Nothing about a bubble
    // is in the shell: "the bubble" is not a thing that exists.
    function makeBubbleEl(id) {
      const el = document.createElement('div');
      el.className = 'bubble';
      el.setAttribute('role', 'dialog');
      el.setAttribute('aria-label', 'comment');
      el.setAttribute('data-thread', id);
      D.shadow.appendChild(el);
      // A BUBBLE CHANGES SIZE FOR REASONS NOBODY ASKED FOR: its markdown lands
      // a frame after its cards do, its composer's Send row folds away the
      // moment focus goes to another bubble, a bot's answer grows under it.
      // Every one of those moves the edge the connector starts from, and none
      // of them is an event this file would otherwise hear about — so the box
      // is watched, and a change of size re-places it and redraws its line.
      try {
        const ro = new ResizeObserver(() => onBubbleResize(id));
        ro.observe(el);
        B.ro[id] = ro;
      } catch (_) { /* no ResizeObserver: the line lags a repaint, nothing worse */ }
      return el;
    }

    // ---- ONE BUBBLE, UPDATED IN PLACE -------------------------------------
    //
    // THE BUG THIS EXISTS FOR. The panel is rebuilt wholesale by render(),
    // which is fine for a pane the reader is scrolled to the bottom of and
    // fatal for a card floating over the words. Sending a message re-rendered
    // the bubble from scratch: the card list jumped back to the top, a fanned
    // stack snapped shut, and the reader lost their place mid-read every time
    // a bot answered.
    //
    // So a bubble is never rebuilt. Its shell is made once; after that every
    // update PATCHES it — the card list by key, the header's two texts, the
    // status line, the address pills. The composer is never touched at all,
    // which is what keeps the draft and the caret; the stack's scroll position
    // is carried across every update; and a live answer is patched by
    // paintStream into a <pre> this reconciler deliberately never replaces.
    //
    // A KEY is what a card IS (a message's timestamp, an outbox entry's id, a
    // stream's key) and a SIG is what it SAYS. Same key and same sig: the node
    // stays, untouched, with whatever the reader has selected inside it.
    function bubbleEntries(t) {
      const target = t.id;
      const out = [], seen = Object.create(null);
      const push = (key, sig, make) => {
        // two messages may share a timestamp; a key must still be unique
        let k = key;
        for (let n = 2; seen[k]; n++) k = key + '#' + n;
        seen[k] = 1;
        out.push({ key: k, sig, make });
      };
      const { top, kids } = nestMsgs(t.msgs || []);
      // an agent card's sig carries its status: the working card and the
      // report share a ts and an id, and the reconciler must repaint the one
      // …and a message carrying proposed edits signs what each card says and
      // what the panel's suggest state says about it (busy, the one-line
      // note, the "shown at the comment's passage" note), so an Accept or a
      // Reject repaints exactly that card
      const sgSig = m => !(m.suggestions && m.suggestions.length) ? ''
        : ' :: sg ' + m.suggestions.map(c => c && [c.id, c.state, c.detail || '',
          TC.on && TC.approx.indexOf(String(c.id || '')) !== -1 ? 'a' : ''].join(':')).join(',')
          + '|' + D.suggest.busy + '|' + (D.suggest.note && D.suggest.note.ts === String(m.ts || '')
            ? D.suggest.note.text : '');
      // …and what its agent blocks say (mode, words, instruction, whether opened or being edited), so a rewrite done elsewhere repaints the card
      const gapSig = m => !(Array.isArray(m.gaps) && m.gaps.length) ? ''
        : ' :: gaps ' + m.gaps.map(g => g && [g.id, g.mode, g.text || '', g.instruction || '', D.gapWhy.has(gapKeyOf(target, m, g || {})) ? 'o' : '', D.gapEdit === gapKeyOf(target, m, g || {}) ? 'e' : ''].join('\u0001')).join('\u0002');
      const sigOf = m => String(m.text == null ? '' : m.text) + ' :: ' + (m.edited ? 'edited' : '') + sgSig(m) + gapSig(m)
        + (isEditOf(D.edit, target, m) ? ' :: editing' : '')
        + (isAgentCard(m) ? ' :: ' + m.agent.status + '|' + m.agent.elapsed_s
          + (m.agent.status === 'working' ? '|' + agentStreamKey(target, m.agent.id) : '') : '');
      for (const m of top) {
        if (!m || m.kind === 'tools') continue;
        push('m|' + m.ts + '|' + (m.author || ''), sigOf(m),
          () => isAgentCard(m) ? agentCardHtml(target, m) : bubbleCardHtml(target, m));
        for (const k of (kids.get(m) || [])) {
          if (k.kind === 'tools') continue;
          push('k|' + k.ts + '|' + k.agent.id, sigOf(k),
            () => `<div class="kids">${agentCardHtml(target, k)}</div>`);
        }
      }
      for (const e of outboxVisible(target)) {
        push('o|' + e.id, e.state + ' :: ' + e.text + ' :: ' + (e.error || ''),
          () => outboxEntryHtml(target, e));
      }
      for (const k of streamKeysFor(target)) {
        // A live block's sig never changes, on purpose: paintStream patches its
        // <pre> sixty times a second, and a reconciler that replaced the node
        // would restart the typewriter and drop the text mid-sentence.
        // …and an agent's stream is typed inside its card above, not here.
        if (D.streams[k].agent && agentCardOnScreen(target, D.streams[k].agent.id)) continue;
        push('s|' + k, 'live', () => streamHtml(k));
      }
      return out;
    }

    // What the stack should hold, squash and all: `cards` for the keyed
    // reconciler, and `lip` for the foot under the scroller (null when the
    // thread is short enough to show whole). The lip is NOT an entry in the
    // stack: it lives in its own slot between the cards and the reply box, so
    // it stays in one place, open or shut, while the reader scrolls up
    // through a fanned stack — and fanning is still a patch, never a rebuild.
    function bubbleWant(t) {
      const all = bubbleEntries(t);
      if (all.length <= BUB_SQUASH_AT) return { cards: all, lip: null };
      const fanned = bubFanned(t.id);
      const hidden = all.length - 1;
      const lip = { sig: (fanned ? 'open' : 'shut') + '|' + hidden,
                    make: () => bubbleFanHtml(t.id, fanned, hidden) };
      return { cards: fanned ? all : [all[all.length - 1]], lip };
    }

    // The reconciler. Returns how many entries are NEW — which is the only
    // thing the scroll rules need to know.
    function patchStack(stack, want) {
      const have = new Map();
      for (const el of [...stack.children]) {
        const k = el.getAttribute('data-bkey');
        if (k) have.set(k, el); else el.remove();
      }
      const wanted = new Set(want.map(w => w.key));
      for (const [k, el] of have) {
        if (!wanted.has(k)) { el.remove(); have.delete(k); }
      }
      const tmp = document.createElement('div');
      let fresh = 0, prev = null;
      for (const w of want) {
        let el = have.get(w.key);
        // same key, different words: the one node that has to be replaced is
        // an edited message, and it is replaced rather than counted as new
        const changed = !!el && el.getAttribute('data-bsig') !== w.sig;
        if (changed) { el.remove(); have.delete(w.key); el = null; }
        if (!el) {
          tmp.innerHTML = w.make();
          el = tmp.firstElementChild;
          if (!el) continue;
          el.setAttribute('data-bkey', w.key);
          el.setAttribute('data-bsig', w.sig);
          if (!changed) fresh++;
        }
        const at = prev ? prev.nextSibling : stack.firstChild;
        if (el !== at) stack.insertBefore(el, at);
        prev = el;
      }
      return fresh;
    }

    // The skeleton, made once per bubble and never again. Everything with
    // state in it — the card list, the composer — is created empty or created
    // whole HERE, and from then on it is only ever patched around.
    function buildBubble(box, t) {
      const fresh = t.id === NEW_ID;
      const struck = fresh && threadMark(t) === 'strike';
      box.classList.toggle('bnew', fresh);
      box.setAttribute('aria-label', fresh ? 'new comment' : 'comment');
      box.innerHTML = `
        <div class="bhrow">
          <span class="bgrip" aria-hidden="true"></span>
          <span class="bq"></span>
          <span class="bnote" hidden></span>
          <span class="bres"></span>
          <button class="brebtn bpanel" type="button" data-act="bubble-panel" data-target="${esc(t.id)}"
            title="${fresh ? 'write this comment in the side panel instead' : 'open this thread in the panel'}"
            aria-label="open in side panel">${PANEL_SVG}</button>
          <button class="brebtn bx" type="button" data-act="bubble-close" data-target="${esc(t.id)}"
            title="${fresh ? 'cancel this comment (Esc)' : 'close this bubble (Esc)'}" aria-label="close">✕</button>
        </div>
        <div class="bbody"><div class="bstack"></div></div>
        <div class="bfoot"></div>
        <button class="bpip" type="button" data-act="bubble-pip" data-target="${esc(t.id)}" hidden
          title="jump to the newest message">new reply ↓</button>
        <div class="bstatus"></div>
        ${fresh
          ? composerHtml(NEW_ID, struck ? 'Why it should go — optional…' : 'Comment on this passage…', '',
              struck ? 'Send files the strikeout — a note is optional' : THREAD_HINT, true)
          : composerHtml(t.id, 'Reply…', '', THREAD_HINT, true)}
        <span class="bsize" title="drag to resize · double-click to reset"
          aria-hidden="true">${SIZE_SVG}</span>`;
      // the reader reaching the foot themselves answers the pip as surely as
      // pressing it does
      const body = box.querySelector('.bbody');
      body.addEventListener('scroll', () => {
        if (body.scrollHeight - body.scrollTop - body.clientHeight < 24) hidePip(t.id);
      }, { passive: true });
    }
    function hidePip(id) {
      const box = bubbleEl(id);
      const pip = box && box.querySelector('.bpip');
      if (pip) pip.hidden = true;
    }
    // the pip pressed: take the reader to the foot, which is what it promised
    function bubbleToFoot(id) {
      const box = bubbleEl(id);
      const body = box && box.querySelector('.bbody');
      if (body) { body.scrollTop = body.scrollHeight; moveFoot('land', { kind: 'bubble', id, at: body.scrollTop }); watchFoot(); }
      hidePip(id);
      return D;
    }

    function renderOneBubble(id) {
      const box = bubbleEl(id);
      if (!box) return;
      const t = bubbleThread(id);
      // the thread went away under us (deleted in another tab, a refetch that
      // no longer carries it): there is nothing to be beside
      if (!t) { hideBubble(id, true); return; }
      if (!box.querySelector('.bstack')) buildBubble(box, t);

      // the thread's own colour, on the bubble AND on its connector: the line
      // is drawn in the same ink as the card's left edge, and the overlay is a
      // sibling rather than a child, so its group has to be told
      const ink = id === NEW_ID ? MY_COLOR : speakerColor(threadAuthor(t));
      box.style.setProperty('--author', ink);
      const g = connGroup(id, true);
      if (g) g.style.setProperty('--author', ink);

      // ---- the header's two texts ----
      const q = box.querySelector('.bq');
      const quote = String(t.quote || '');
      if (q && q.textContent !== quote) { q.textContent = quote; q.title = quote; }
      const note = box.querySelector('.bnote');
      if (note) {
        const n = B.note[id] || '';
        if (note.textContent !== n) note.textContent = n;
        note.hidden = !n;
      }

      // ---- ✓ / ↺, the thread's verdict, from the bubble too ----
      // A change the bots made is approved by filing its thread, and a reader
      // reading in bubbles never opens the panel — so the ✓ (and its undo, ↺)
      // sit in the bubble's own header, wired to the panel's same doResolve.
      const res = box.querySelector('.bres');
      if (res) {
        const html = id === NEW_ID ? ''
          : threadReq(id) === 'resolving' ? '<span class="brebtn busy" aria-hidden="true">◌</span>'
          : isResolved(t)
            ? `<button class="brebtn breopen" type="button" data-act="reopen" data-target="${esc(id)}"
                title="reopen — back to the list, highlight back to yellow" aria-label="reopen this thread">↺</button>`
            : `<button class="brebtn bresolve" type="button" data-act="resolve" data-target="${esc(id)}"
                title="${isAddressed(t) ? 'approve — files this thread and the highlight turns green'
                  : 'resolve — it files itself and the highlight turns green'}" aria-label="resolve this thread">✓</button>`;
        // keyed on the markup we wrote, not on innerHTML (which the browser
        // re-serializes): an unchanged verdict leaves the button alone
        if (res._k !== html) { res._k = html; res.innerHTML = html; }
      }

      // ---- the card list, patched ----
      const body = box.querySelector('.bbody');
      const stack = box.querySelector('.bstack');
      // WHERE THE READER IS, asked BEFORE anything moves. "At the foot" is the
      // only state that means "carry me along"; anywhere else means "leave me
      // exactly where I am", and a new card that lands out of sight is
      // announced rather than scrolled to.
      const wasAtFoot = body.scrollHeight - body.scrollTop - body.clientHeight < 24;
      const top = body.scrollTop;
      const want = bubbleWant(t);
      const fresh = patchStack(stack, want.cards);
      // the lip's slot is outside the scroller, so redrawing it moves nobody;
      // it is redrawn only when what it says changes
      const foot = box.querySelector('.bfoot');
      if (foot) {
        const sig = want.lip ? want.lip.sig : '';
        if (foot.getAttribute('data-bsig') !== sig) {
          foot.innerHTML = want.lip ? want.lip.make() : '';
          foot.setAttribute('data-bsig', sig);
        }
      }
      if (wasAtFoot) body.scrollTop = body.scrollHeight;
      else {
        body.scrollTop = top;
        if (fresh) {
          const pip = box.querySelector('.bpip');
          if (pip) pip.hidden = false;
        }
      }

      // ---- the status line, which holds nothing the reader is in the middle of ----
      const st = box.querySelector('.bstatus');
      if (st) {
        const html = statusHtml(t.id);
        if (st.innerHTML !== html) st.innerHTML = html;
      }
      // ---- and the address pills, patched exactly as syncRoutes patches the
      // panel's: the composer itself is NEVER rebuilt, because rebuilding it
      // is how you lose a draft and a caret ----
      const row = box.querySelector('.composer .routes');
      if (row) {
        const now = routeNow(t.id);
        row.querySelectorAll('.rpill').forEach(b => {
          const on = b.dataset.route === now;
          b.classList.toggle('on', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }
      const ta = box.querySelector('.composer textarea');
      const comp = box.querySelector('.composer');
      if (ta && comp) comp.classList.toggle('has-draft', !!ta.value.trim());
      // …and what a `/lasso` typed here is doing, drawn above the composer as
      // in the panel. Only that block is swapped, never the composer.
      if (comp && comp.parentNode) {
        const lh = lassoHtml(id);
        if (box._lassoHtml !== lh) {
          box._lassoHtml = lh;
          comp.parentNode.querySelectorAll(':scope > .lassostrip, :scope > .lassofind')
            .forEach(n => { if (!n.classList.contains('frombot')) n.remove(); });
          if (lh) comp.insertAdjacentHTML('beforebegin', lh);
        }
      }
      // …and its Send. doSend locks the button "until the render below", which
      // in the panel means until the composer is rebuilt; a bubble's never is,
      // so the lock is released here — held only while a NEW thread's first
      // message is in flight, the one case where a second click must not land
      const send = box.querySelector('.composer .send');
      if (send) send.disabled = id === NEW_ID && inFlight(NEW_ID);
    }

    // Every open bubble, repainted. Called from render(), BEFORE fillMarkdown
    // — the cards park their text in the same slot map every other message
    // does, and fillMarkdown clears the map when it is done.
    function renderBubbles() {
      if (!D.mounted || !B.open.length) return;
      for (const id of B.open.slice()) renderOneBubble(id);
      placeAllBubbles();
    }

    // ---- where one goes ---------------------------------------------------
    // THE CANDIDATES, in preference order: under the mark, over it, and beside
    // it on whichever side has the room. NOTHING IS CLAMPED HERE — this is the
    // bubble's place relative to its passage, and the passage is free to be
    // anywhere, including off the glass. chooseOffset() does the clamping, once,
    // at the moment the reader is actually looking.
    function bubbleCandidates(id, bw, bh) {
      const W = window.innerWidth, H = window.innerHeight;
      const u = unionRect(markRects(id));
      if (!u) return [{ x: Math.max(BUB_PAD, (W - bw) / 2), y: Math.max(BUB_PAD, (H - bh) / 2) }];
      const room = { left: u.left - BUB_PAD, right: W - u.right - BUB_PAD };
      const sideX = room.right >= room.left ? u.right + BUB_GAP : u.left - BUB_GAP - bw;
      return [
        { x: u.left - 6, y: u.bottom + BUB_GAP },          // under it
        { x: u.left - 6, y: u.top - BUB_GAP - bh },        // over it
        { x: sideX, y: u.cy - bh / 2 },                    // beside it
        { x: room.right >= room.left ? u.left - BUB_GAP - bw : u.right + BUB_GAP,
          y: u.cy - bh / 2 },                              // …and the other side
      ];
    }
    // HOW BAD A CANDIDATE IS, in two currencies. `offGlass` is how many pixels
    // of the bubble would hang off the window; `clearOfOthers` is whether it
    // would lie over a bubble that is already up.
    const offGlass = (p, bw, bh) => Math.max(0, BUB_PAD - p.x) + Math.max(0, BUB_PAD - p.y)
      + Math.max(0, p.x + bw - (window.innerWidth - BUB_PAD))
      + Math.max(0, p.y + bh - (window.innerHeight - BUB_PAD));
    function clearOfOthers(id, p, bw, bh) {
      const box = { left: p.x, top: p.y, right: p.x + bw, bottom: p.y + bh };
      for (const other of B.open) {
        if (other === id) continue;
        const el = bubbleEl(other);
        if (!el) continue;
        if (overlaps(box, el.getBoundingClientRect())) return false;
      }
      return true;
    }
    // THE FIRST PLACEMENT, and the only one that reasons about the glass or
    // about the other bubbles. It writes an OFFSET from the first candidate,
    // not a position — everything afterwards is that offset added to wherever
    // the mark has got to, which is what makes a bubble travel with its text.
    //
    // NOT STACKING OUTRANKS EVERYTHING ELSE. A card laid over the one the
    // reader is already reading is the failure this exists to prevent, and it
    // is a far worse failure than a card hanging a few pixels off the bottom
    // of the window. The first version of this got the ranking the wrong way
    // round — it took the first side that fitted the window and cheerfully
    // covered its neighbour — so the two costs are now weighed against each
    // other rather than tried in sequence: every side, and every side stepped
    // diagonally out and back 24px at a time (the way a window manager offsets
    // a duplicate), scored as overlap ≫ pixels off the glass ≫ how far this is
    // from the side we would have picked first.
    function chooseOffset(id, bw, bh) {
      const cand = bubbleCandidates(id, bw, bh);
      const home = cand[0];
      const pool = [];
      cand.forEach((p, i) => {
        pool.push({ p, cost: i });                       // the sides, in preference order
        for (let k = 1; k <= 12; k++) {
          for (const sign of [1, -1]) {
            pool.push({ p: { x: p.x + BUB_NUDGE * k * sign, y: p.y + BUB_NUDGE * k * sign },
                        cost: 10 + k });
          }
        }
      });
      let best = home, score = Infinity;
      for (const { p, cost } of pool) {
        const s = (clearOfOthers(id, p, bw, bh) ? 0 : 100000)
          + 4 * offGlass(p, bw, bh) + cost;
        if (s < score) { score = s; best = p; }
      }
      return { dx: best.x - home.x, dy: best.y - home.y };
    }
    function placeBubble(id) {
      const box = bubbleEl(id);
      if (!box) return;
      // the remembered size first, so the measurement below is of the box the
      // reader actually made rather than of the one it would have been
      const sz = B.size[id];
      if (sz) {
        box.style.width = sz.w + 'px';
        box.style.height = sz.h + 'px';
        box.style.maxWidth = 'none';
        box.style.maxHeight = 'none';
      }
      // NO PAINT, BUT PLACED BEFORE: stay exactly where it is. The marks are
      // repainted wholesale on every setPage, and a new comment's paint is
      // re-keyed from '__new__' to its real id a moment before its bubble is
      // — in that gap the fallback below would fling the box to the middle
      // of the glass for a frame. drawConnector hides the line and looks again.
      if (box.style.left && !markRects(id).length) { drawConnector(id, null); return; }
      const bw = box.offsetWidth || 320, bh = box.offsetHeight || 160;
      const home = bubbleCandidates(id, bw, bh)[0];
      const o = B.off[id] || { dx: 0, dy: 0 };
      // NO CLAMP. The mark is where it is; so is its bubble.
      box.style.left = (home.x + o.dx) + 'px';
      box.style.top = (home.y + o.dy) + 'px';
      drawConnector(id, {
        left: home.x + o.dx, top: home.y + o.dy,
        right: home.x + o.dx + bw, bottom: home.y + o.dy + bh,
        cx: home.x + o.dx + bw / 2, cy: home.y + o.dy + bh / 2 });
    }
    // A BUBBLE THAT STARTED AS A NEW COMMENT was placed when it held only a
    // composer — a few lines tall — and then the bot's answer grows it, often
    // far past the room it was given, which put its own reply box below the
    // fold. So while its passage is on the glass and the reader has neither
    // dragged nor sized it, a bubble like that whose growth has carried it off
    // the glass, or down over its own words, is placed again by the same
    // scoring the first placement used
    // (fanning does the same, for the same reason). Only then: a bubble that
    // fits is never moved under the reader, and every other bubble keeps the
    // never-re-picked rule exactly as before.
    function onBubbleResize(id) {
      if (!isBubbleOpen(id)) return;
      if (bubPlace(id) === 'growing' && !B.size[id] && !B.drag) {
        const box = bubbleEl(id);
        const u = unionRect(markRects(id));
        if (box && u && u.bottom > 0 && u.top < window.innerHeight) {
          const r = box.getBoundingClientRect();
          // …or grown DOWN over its own passage, which is what a box placed
          // above its words does when it gets taller
          const onWords = markRects(id).some(m => overlaps(r, m));
          // a message opened for editing is the reader working IN the bubble:
          // it stays where it is unless it would actually hang off the glass
          const editing = !!box.querySelector('.composer[data-target="__edit__"]');
          if ((onWords && !editing) || offGlass({ x: r.left, y: r.top }, r.width, r.height) > 0) {
            B.off[id] = chooseOffset(id, r.width, r.height);
          }
        }
      }
      placeBubble(id);
    }
    function placeAllBubbles() {
      const svg = D.el.bconn;
      if (svg) svg.setAttribute('viewBox', '0 0 ' + window.innerWidth + ' ' + window.innerHeight);
      for (const id of B.open) placeBubble(id);
      if (svg) {
        if (B.open.length) svg.removeAttribute('hidden');
        else svg.setAttribute('hidden', '');
      }
    }

    // ---- the line that joins one bubble to its mark -----------------------
    // A cubic from the bubble's nearest edge to the mark's nearest edge, with
    // a head at the mark end. The control points are pulled along whichever
    // axis the two are furthest apart on, by a fraction of the distance —
    // which is what makes it a short hook when the bubble is beside its mark
    // and a long, gentle S when the reader has carried it across the window.
    // It is never a target: pointer-events are off in drawer.css, so this can
    // lie over the article without taking a single click from it.
    //
    // One <g> per bubble inside the one overlay, each carrying its own thread's
    // --author. Drawn in the same viewport coordinates the bubble is placed in,
    // so a bubble that has scrolled off the glass takes its line with it and
    // the two never come apart.
    function connGroup(id, make) {
      const svg = D.el.bconn;
      if (!svg) return null;
      let g = svg.querySelector('g[data-thread="' + cssq(id) + '"]');
      if (!g && make) {
        g = document.createElementNS(SVGNS, 'g');
        g.setAttribute('data-thread', id);
        const line = document.createElementNS(SVGNS, 'path');
        line.setAttribute('class', 'bline');
        const head = document.createElementNS(SVGNS, 'path');
        head.setAttribute('class', 'barrow');
        g.appendChild(line);
        g.appendChild(head);
        svg.appendChild(g);
      }
      return g;
    }
    function dropConnector(id) {
      const g = connGroup(id, false);
      if (g && g.parentNode) g.parentNode.removeChild(g);
      delete B.conn[id];
    }
    function drawConnector(id, box) {
      const g = connGroup(id, true);
      if (!g) return;
      const rs = markRects(id);
      // ATTRIBUTES, NEVER `.hidden`. `hidden` is an IDL property of
      // HTMLElement and an <svg> is not one: assigning to it sets a JavaScript
      // property nobody reads and leaves the attribute — and the [hidden] rule
      // in drawer.css — exactly where it was. The connector was invisible for
      // precisely this reason the first time it was drawn.
      if (!rs.length) {
        g.setAttribute('hidden', '');
        delete B.conn[id];
        // The page's marks are REPAINTED wholesale when the record changes
        // (content.js re-anchors on every setPage), so "no paint" is routinely
        // a gap of one frame rather than a missing passage. Look again on the
        // next frame, a few times, rather than leaving a bubble sitting there
        // visibly unattached until something else happens to move it.
        const n = (B.retry[id] || 0) + 1;
        if (n <= 8) {
          B.retry[id] = n;
          requestAnimationFrame(() => { if (isBubbleOpen(id)) placeBubble(id); });
        }
        return;
      }
      B.retry[id] = 0;
      let best = rs[0], bd = Infinity;
      for (const r of rs) {
        const p = nearestOn(r, box.cx, box.cy);
        const d = (p.x - box.cx) * (p.x - box.cx) + (p.y - box.cy) * (p.y - box.cy);
        if (d < bd) { bd = d; best = r; }
      }
      const to = nearestOn(best, box.cx, box.cy);
      const from = nearestOn(box, (best.left + best.right) / 2, (best.top + best.bottom) / 2);
      const dx = to.x - from.x, dy = to.y - from.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const k = Math.min(0.42 * dist, 150);
      const horiz = Math.abs(dx) >= Math.abs(dy);
      const sx = dx >= 0 ? 1 : -1, sy = dy >= 0 ? 1 : -1;
      const c1 = horiz ? { x: from.x + sx * k, y: from.y } : { x: from.x, y: from.y + sy * k };
      const c2 = horiz ? { x: to.x - sx * k, y: to.y } : { x: to.x, y: to.y - sy * k };
      const line = g.querySelector('.bline');
      if (line) {
        line.setAttribute('d', 'M' + r1(from.x) + ' ' + r1(from.y)
          + ' C' + r1(c1.x) + ' ' + r1(c1.y) + ', ' + r1(c2.x) + ' ' + r1(c2.y)
          + ', ' + r1(to.x) + ' ' + r1(to.y));
      }
      // the head points the way the curve ARRIVES: the tangent at the end of a
      // cubic is the line from its second control point to its endpoint
      const head = g.querySelector('.barrow');
      if (head) {
        const a = Math.atan2(to.y - c2.y, to.x - c2.x), w = 0.42;
        head.setAttribute('d',
          'M' + r1(to.x) + ' ' + r1(to.y)
          + ' L' + r1(to.x - BUB_ARROW * Math.cos(a - w)) + ' ' + r1(to.y - BUB_ARROW * Math.sin(a - w))
          + ' L' + r1(to.x - BUB_ARROW * Math.cos(a + w)) + ' ' + r1(to.y - BUB_ARROW * Math.sin(a + w))
          + ' Z');
      }
      g.removeAttribute('hidden');
      B.conn[id] = { x1: from.x, y1: from.y, x2: to.x, y2: to.y };
    }

    // ---- z-order ----------------------------------------------------------
    // The one the reader touched last is the one in front. Done with z-index
    // rather than with DOM order: re-parenting an element blurs whatever is
    // focused inside it, and "click into a background bubble's reply box"
    // would then lose the caret every single time.
    function applyZ() {
      B.open.forEach((id, i) => {
        const el = bubbleEl(id);
        if (el) el.style.zIndex = String(10 + i);
      });
    }
    function raiseBubble(id) {
      const at = B.open.indexOf(id);
      if (at < 0 || at === B.open.length - 1) return;
      B.open.splice(at, 1);
      B.open.push(id);
      applyZ();
    }

    // ---- the two gestures -------------------------------------------------
    // Pointer events, so a mouse and a finger are the same gesture. The header
    // MOVES it and the corner grip RESIZES it; a drag started on the text
    // would fight text selection, and one started in the composer would be a
    // slip of the hand. Both write their answer per thread as the reader
    // moves, so letting go stores nothing and nothing is lost if the pointer is.
    function onBubbleDown(e) {
      const t = e.target;
      if (!t || !t.closest) return;
      const box = t.closest('.bubble');
      if (!box) return;
      const id = box.getAttribute('data-thread');
      if (!id || !isBubbleOpen(id)) return;
      raiseBubble(id);                              // touching one brings it forward
      if (e.button != null && e.button !== 0) return;
      const r = box.getBoundingClientRect();
      if (t.closest('.bsize')) {
        B.drag = { id, mode: 'size', px: e.clientX, py: e.clientY, w0: r.width, h0: r.height };
        box.classList.add('sizing');
        e.preventDefault();
        return;
      }
      if (!t.closest('.bhrow') || t.closest('button')) return;   // ✕ and open-in-panel are buttons
      B.drag = { id, mode: 'move', px: e.clientX, py: e.clientY, x0: r.left, y0: r.top };
      box.classList.add('dragging');
      e.preventDefault();
    }
    function onBubbleMove(e) {
      const g = B.drag;
      if (!g || !isBubbleOpen(g.id)) return;
      const box = bubbleEl(g.id);
      const W = window.innerWidth, H = window.innerHeight;
      if (g.mode === 'size') {
        // The cap is the glass MEASURED FROM WHERE THIS BUBBLE STARTS, not the
        // window's width and height: a bubble half way down the page that grew
        // to the full height of the window would put its own composer and its
        // own size grip below the fold, and the reader would have no way to
        // give either of them back. The corner follows the pointer, and the
        // pointer is on the glass.
        const r = bubbleEl(g.id).getBoundingClientRect();
        const maxW = Math.max(BUB_MIN_W, W - BUB_PAD - r.left);
        const maxH = Math.max(BUB_MIN_H, H - BUB_PAD - r.top);
        B.size[g.id] = {
          w: Math.round(bclamp(BUB_MIN_W, g.w0 + (e.clientX - g.px), maxW)),
          h: Math.round(bclamp(BUB_MIN_H, g.h0 + (e.clientY - g.py), maxH)),
        };
        placeBubble(g.id);
        return;
      }
      const bw = box.offsetWidth, bh = box.offsetHeight;
      // THE ONE PLACE A BUBBLE IS HELD ON THE GLASS, and it is held there by
      // the pointer: you cannot drag something to where your finger is not.
      const x = bclamp(BUB_PAD, g.x0 + (e.clientX - g.px), Math.max(BUB_PAD, W - bw - BUB_PAD));
      const y = bclamp(BUB_PAD, g.y0 + (e.clientY - g.py), Math.max(BUB_PAD, H - bh - BUB_PAD));
      const home = bubbleCandidates(g.id, bw, bh)[0];
      B.off[g.id] = { dx: x - home.x, dy: y - home.y };
      moveBubbleHow(g.id, 'drag');   // theirs now: nothing re-picks it
      placeBubble(g.id);
    }
    function onBubbleUp() {
      const g = B.drag;
      if (!g) return;
      B.drag = null;
      const box = bubbleEl(g.id);
      if (box) box.classList.remove('dragging', 'sizing');
    }
    // Double-clicking the grip puts the box back to its natural size — the
    // same gesture, and the same meaning, as double-clicking the panel's own
    // resize grip.
    function resetBubbleSize(id) {
      if (!id) return;
      delete B.size[id];
      const box = bubbleEl(id);
      if (box) { box.style.width = ''; box.style.height = ''; box.style.maxWidth = ''; box.style.maxHeight = ''; }
      placeBubble(id);
    }
    function wireBubble() {
      if (B.wired || typeof window === 'undefined' || !D.mounted) return;
      B.wired = true;
      // capture, because a scroll does not bubble: a PDF page scrolling inside
      // its own container has to move every bubble exactly as the window does
      const follow = () => { if (bubbleOpen()) placeAllBubbles(); };
      window.addEventListener('scroll', follow, true);
      window.addEventListener('resize', follow);
      // Delegated on the shadow root, so a bubble made a minute from now needs
      // no wiring of its own.
      D.shadow.addEventListener('pointerdown', onBubbleDown);
      D.shadow.addEventListener('dblclick', e => {
        if (!isTrustedEvent(e)) return;
        const grip = e.target && e.target.closest && e.target.closest('.bubble .bsize');
        if (!grip) return;
        e.preventDefault();
        resetBubbleSize(grip.closest('.bubble').getAttribute('data-thread'));
      });
      // on the window and not on the header: the header is rebuilt by every
      // render, and a gesture must survive a bot's answer landing mid-drag
      window.addEventListener('pointermove', onBubbleMove, true);
      window.addEventListener('pointerup', onBubbleUp, true);
      window.addEventListener('pointercancel', onBubbleUp, true);
    }

    // ---- open, shut, fan --------------------------------------------------
    function showBubble(id) {
      mount();
      if (!D.mounted || !id) return D;
      if (D.opened) return D;             // the panel wins: never both at once
      if (isBubbleOpen(id)) { raiseBubble(id); return D; }
      wireBubble();
      // THE CAP. Twelve cards over an article is already a lot and a
      // thirteenth is a reader who has lost track; the oldest gives way, and
      // the new one says so for a few seconds rather than letting one vanish
      // silently.
      let evicted = false;
      while (B.open.length >= BUB_MAX) { hideBubble(B.open[0]); evicted = true; }
      B.el[id] = makeBubbleEl(id);
      B.open.push(id);
      if (evicted) {
        B.note[id] = 'oldest closed';
        setTimeout(() => { if (B.note[id]) { delete B.note[id]; if (isBubbleOpen(id)) renderOneBubble(id); } },
          BUB_NOTE_MS);
      }
      applyZ();
      render();                           // renderBubbles, then the markdown, then the place
      // the first placement is the only one that reasons about the glass, and
      // it happens AFTER the render, because it needs the box's real size
      const el = bubbleEl(id);
      if (el && !B.off[id]) {
        B.off[id] = chooseOffset(id, el.offsetWidth || 320, el.offsetHeight || 160);
        placeBubble(id);
      }
      const ta = el && el.querySelector('.composer textarea');
      if (ta) { try { ta.focus({ preventScroll: true }); } catch (_) { ta.focus(); } }
      return D;
    }
    // `id` omitted means the front-most one, which is what Esc means.
    // Closing the NEW comment's bubble (✕, Esc, the switch going back to
    // panel) is cancelling it, as closing the panel on its card always was —
    // unless `keepNew`, which is the panel taking it over (open()), or the
    // bubble being replaced by a fresh selection. A message already on its way
    // is never cancelled under itself: the thread will exist in a moment.
    function hideBubble(id, keepNew) {
      if (!D.mounted) return D;
      const who = id || frontBubble();
      if (!who || !isBubbleOpen(who)) return D;
      const cancel = who === NEW_ID && !keepNew && !!D.pending && !inFlight(NEW_ID);
      harvestDrafts();                    // a half-typed reply is not thrown away
      const el = B.el[who];
      // …and the panel's own copy of this composer is brought up to date with
      // it. The panel's box was never typed in while the bubble held the
      // thread, and the next render's harvest reads the PANEL's box — empty —
      // which would delete the very draft just saved ("open in panel" arrived
      // with an empty box).
      D.shadow.querySelectorAll('.composer[data-target="' + cssq(who) + '"] textarea').forEach(ta => {
        if (!el || !el.contains(ta)) ta.value = D.drafts[who] || '';
      });
      if (el && el.parentNode) el.parentNode.removeChild(el);
      try { if (B.ro[who]) B.ro[who].disconnect(); } catch (_) { /* gone already */ }
      delete B.ro[who];
      delete B.retry[who];
      moveBubbleHow(who, 'close');
      delete B.el[who];
      B.open = B.open.filter(x => x !== who);
      if (B.drag && B.drag.id === who) B.drag = null;
      dropConnector(who);
      delete B.note[who];
      applyZ();
      if (!B.open.length && D.el.bconn) D.el.bconn.setAttribute('hidden', '');
      if (cancel) cancelNew();
      return D;
    }
    function hideAllBubbles(keepNew) {
      for (const id of B.open.slice()) hideBubble(id, keepNew);
      return D;
    }
    // THE NEW COMMENT BECOMES ITS THREAD. Same element, same place on the
    // glass, same size and fan state, same z-order — only the name changes,
    // and the shell is rebuilt once so its buttons and composer name the real
    // thread (the composer is empty: its words have just been sent). The
    // ResizeObserver closes over the old name and is made again.
    function rekeyBubble(from, to) {
      if (!from || !to || from === to || !isBubbleOpen(from) || isBubbleOpen(to)) return;
      const el = B.el[from];
      try { if (B.ro[from]) B.ro[from].disconnect(); } catch (_) { /* gone already */ }
      delete B.ro[from];
      delete B.el[from];
      B.el[to] = el;
      B.open = B.open.map(x => (x === from ? to : x));
      for (const k of ['off', 'how', 'size', 'conn', 'note']) {
        if (B[k][from] !== undefined) { B[k][to] = B[k][from]; delete B[k][from]; }
      }
      delete B.retry[from];
      if (B.drag && B.drag.id === from) B.drag.id = to;
      const g = connGroup(from, false);
      if (g) g.setAttribute('data-thread', to);
      el.setAttribute('data-thread', to);
      el.classList.remove('bnew');
      moveBubbleHow(to, 'adopt');
      // keep the caret where it was: a reader who just pressed Enter is still
      // in this box and may well type the next line straight away
      const hadFocus = !!(D.shadow.activeElement && el.contains(D.shadow.activeElement));
      el.innerHTML = '';
      try {
        const ro = new ResizeObserver(() => onBubbleResize(to));
        ro.observe(el);
        B.ro[to] = ro;
      } catch (_) { /* no ResizeObserver: as in makeBubbleEl */ }
      renderOneBubble(to);
      if (hadFocus) {
        const ta = el.querySelector('.composer textarea');
        if (ta) { try { ta.focus({ preventScroll: true }); } catch (_) { ta.focus(); } }
      }
    }
    // "write this in the side panel instead": the unsent comment, draft and
    // address and all, onto the panel's own new-comment card — which is where
    // a selection would have put it with the switch at panel.
    function newToPanel() {
      hideAllBubbles(true);               // harvests the draft on the way out
      if (!D.pending) return D;
      D.focused = NEW_ID;
      open('comments');
      render();
      const ta = D.shadow.querySelector('.card.pending textarea');
      if (ta) { ta.focus(); D.el.comments.scrollTop = 0; }
      return D;
    }
    // Fanning a stack open is the one thing that changes a bubble's size
    // without the reader's hand on its edge — five cards where there was one.
    // A bubble placed under its mark can easily not fit any more, and being
    // page-anchored it will not be clamped back: it would simply hang off the
    // bottom with its composer out of reach. So a fan RE-PICKS the placement,
    // exactly as opening does — unless the reader has dragged this one, in
    // which case where it sits is their decision and not ours.
    function fanBubble(id) {
      const who = id || frontBubble();
      if (!who) return D;
      const opening = !bubFanned(who);
      moveBubbleHow(who, opening ? 'fan' : 'unfan');
      render();
      const el = bubbleEl(who);
      if (el && bubPlace(who) !== 'theirs') {
        B.off[who] = chooseOffset(who, el.offsetWidth || 320, el.offsetHeight || 160);
        placeBubble(who);
      }
      // …and the reader is put at the NEWEST card, the foot of the stack: they
      // were reading it when they pressed the lip (which sits right under it),
      // and they go back in time by scrolling up from there. Set after the
      // placement is re-picked, because that can change the scroller's height.
      const body = el && el.querySelector('.bbody');
      if (body && opening) { body.scrollTop = body.scrollHeight; moveFoot('land', { kind: 'bubble', id: who, at: body.scrollTop }); watchFoot(); }
      return D;
    }
    // WHAT A CLICK ON A HIGHLIGHT MEANS, when bubbles are on. Answers true
    // when it has handled it, so content.js keeps exactly one road to the
    // panel and this is a fork in front of it rather than a copy of it.
    // The toggle is PER THREAD: the same mark again closes that one bubble and
    // leaves every other where it is.
    function bubbleClick(id) {
      if (!bubblesOn() || !id) return false;
      mount();
      if (!D.mounted) return false;
      if (D.opened) return false;         // panel open ⇒ no bubble, ever
      if (isBubbleOpen(id)) { hideBubble(id); return true; }
      showBubble(id);
      return true;
    }

    function showPicks(x, y, ids) {
      mount();
      if (!D.mounted) return D;   // mount() can refuse: no stylesheet, no drawer
      const rows = (ids || []).map(threadById).filter(Boolean);
      // one thread, or none we know about, is not a choice — the caller's own
      // single-mark path has already run, so this simply shows nothing
      if (rows.length < 2) { hidePicks(); return D; }
      const box = D.el.markpick;
      box.innerHTML = rows.map(t => {
        const r = pickRow(t);
        return `<button class="pickrow${r.struck ? ' struck' : ''}" type="button" role="menuitem"
  data-thread="${esc(t.id)}"><span class="pdot ${esc(r.paint)}" aria-hidden="true"></span><span
  class="pkind">${esc(r.kind)}</span><span class="pwhat">${esc(r.what)}</span>${
  r.state ? `<span class="pstate">${esc(r.state)}</span>` : ''}${
  r.where ? `<span class="pwhere">${esc(r.where)}</span>` : ''}</button>`;
      }).join('');
      box.classList.add('on');
      // measured after it is displayable, so a three-row chooser near the foot
      // of the window comes UP rather than off the bottom
      const w = box.offsetWidth || 260, h = box.offsetHeight || 90;
      box.style.left = Math.max(8, Math.min(x, window.innerWidth - w - 8)) + 'px';
      box.style.top = (y + 8 + h > window.innerHeight - 8
        ? Math.max(8, y - 8 - h) : y + 8) + 'px';
      const first = box.querySelector('.pickrow');
      if (first) first.focus();
      return D;
    }
    function hidePicks() {
      if (!D.mounted) return D;
      D.el.markpick.classList.remove('on');
      D.el.markpick.innerHTML = '';
      return D;
    }
    function picksOpen() { return !!(D.mounted && D.el.markpick.classList.contains('on')); }
    // Choosing a row is a click on that mark, and nothing more: the same
    // open → focus → scrollToThread a direct click does, so `reveal` unfolds a
    // resolved card out of the archive and `focus` releases a send-hold under
    // its own rule. There is no second path to keep in step.
    function choosePick(id) {
      hidePicks();
      if (!id) return D;
      // …and where bubbles are the reader's setting, choosing a row is the
      // click they meant to make: the same bubble a single mark would have
      // opened. Always an OPEN and never the toggle — the reader has just
      // pointed at this row, which cannot mean "put it away".
      if (bubblesOn() && !D.opened) { showBubble(id); return D; }
      open('comments');
      focus(id);
      scrollToThread(id);
      return D;
    }

    // ---- companion events -----------------------------------------------
    // One event must never be able to take the drawer down with it. Everything
    // live — the working chip, the streaming text, the answer itself — arrives
    // through here, so an exception thrown on one event used to end the
    // conversation: the listener died, every later event went unhandled, and
    // the reader was left looking at a stale pane with no error and no clue.
    // Whatever the malformed thing was, it is logged and the next event is
    // handled normally; content.js turns the failure into a refetch, so the
    // record still wins.
    function onEvent(ev) {
      try { return applyEvent(ev); }
      catch (e) {
        // nothing of the event is touched again in here: reading it is what
        // threw in the first place
        console.warn('[botference] event ignored:', (e && e.message) || e);
        D.badEvents = (D.badEvents || 0) + 1;
        return undefined;
      }
    }
    function applyEvent(ev) {
      if (!ev) return;
      if (ev.type === 'bridge') { D.bridge = ev.error ? (ev.state + ' — ' + ev.error) : ev.state; paintFoot(); return; }
      // A card settled in the vault. It is broadcast to every tab because the
      // vault is global, and it is the only moment this drawer can honestly
      // say whether the question got written — the capture click could only
      // ever report that a turn had been queued.
      if (ev.type === 'question') {
        refreshDue();
        if (ev.state === 'failed') qnote(`that question could not be written — ${ev.error || 'the reply did not parse'}`, true);
        // a rewrite is not a filing, and saying so in the same words would tell
        // the reader they had just made a second card — which is the thing the
        // revision path exists to stop
        else if (ev.revised) qnote('the question was rewritten — when it comes back next is unchanged');
        else if (ev.state === 'live') qnote('a question was filed — it is in the quiz now');
        render();
        return;
      }
      // Model switches, context gauges and relays are broadcast to every tab;
      // this is the push channel that keeps an open popover honest. It fires on
      // meaningful change only (pct/model/relay/auto_relay — not token creep),
      // so it is cheap to render straight into the live DOM.
      if (ev.type === 'models') {
        if (ev.current) D.models.current = Object.assign({}, D.models.current, ev.current);
        if (ev.options !== undefined) D.models.options = ev.options;
        if (ev.status !== undefined) D.models.status = ev.status;
        // effort travels with the models broadcast (same null-until-the-bridge
        // -speaks rule); verbosity is a plain string the companion owns
        if (ev.effort !== undefined) D.models.effort = ev.effort;
        if (ev.verbosity) D.models.verbosity = ev.verbosity;
        if (ev.first_reply) D.models.first_reply = ev.first_reply;
        if (ev.bridge) D.models.bridge = ev.bridge;
        // the command table rides the same broadcast (chat.mjs modelsEvent)
        if (Array.isArray(ev.commands) && ev.commands.length) {
          D.commands = ev.commands;
          if (popIs('help')) paintHelp();
        }
        // which auth each agent bills, and whether there is a key to bill —
        // the companion's own setting, and the only thing that can settle a
        // billing switch waiting on a key
        ingestKeys(ev.keys);
        if (popIs('models')) syncModels();
        return;
      }
      // the round the reader started, as the companion sees it (server.mjs
      // roundTurn). Straight into the strip: it is state, not history, and
      // nothing here recomputes any of it.
      if (ev.type === 'round') { D.round = ev; paintRound(); return; }
      if (ev.type !== 'chat') return;
      // A library event is a page chat on the reserved url; give it its own
      // target here and everything downstream — chips, streams, the window,
      // outbox reconciliation — works on it without knowing what it is.
      const target = isLibraryUrl(ev.url) ? LIBRARY_TARGET : (ev.target || PAGE_TARGET);
      // Something about a turn we were waiting on (or had lost touch with) is
      // proof it has begun, even if the turn-start that should have said so
      // never reached us. An idle chat is not started this way: a stray event
      // is not a turn, and the companion's record settles it on the next look.
      const begun = () => {
        const m = turnOf(target);
        if (m === 'waiting' || m === 'lost') { moveTurn(target, 'start'); return true; }
        return false;
      };
      switch (ev.kind) {
        case 'video-watch':
          begun();
          if (turnBusy(target)) moveTurn(target, 'hear', { watching: ev.state === 'start' ? (ev.url || 'a video') : '' });
          render();
          break;
        case 'turn-start':
          // closes the "queued…" window for any send still in flight (its
          // stamp has moved). An older companion sends no `agents`; the chip
          // then stays generic.
          moveTurn(target, 'start', { agents: ev.agents });
          delete D.notes[target];
          render();
          break;
        case 'stream': {
          if (begun()) render();
          const key = ev.stream_id || (ev.model + ':' + target);
          const s = D.streams[key]
            || (D.streams[key] = { who: ev.model || 'claude', target, text: '', shown: 0, done: false,
              agent: ev.agent || null });
          if (ev.agent) s.agent = ev.agent;
          s.text += (ev.text || '');
          s.done = false;
          // in instant mode `shown` is simply kept at the end, so a reader who
          // flips the switch mid-answer does not watch the text rewind
          if (!typewriterOn()) s.shown = s.text.length;
          // the floor has moved: redraw so the spinning ring follows it — a
          // build agent is not on the roster; its card spins for itself
          if (ev.model && ev.model !== 'agent' && turnBusy(target)) {
            const was = D.turns[target].speaker;
            moveTurn(target, 'hear', { speaker: ev.model });
            if (was !== ev.model) render();
          }
          // fast path: patch the live <pre> instead of rebuilding the pane
          if (!paintStream(key)) render();
          startTyping();
          break;
        }
        case 'stream-done': {
          // keep the text on screen; the authoritative `reply` clears it.
          // But nothing more is coming, so whatever the drain is still holding
          // back is drained at the fast rate — the last words of an answer are
          // not made to wait on an effect.
          const key = ev.stream_id || (ev.model + ':' + target);
          const s = D.streams[key];
          if (s) { s.done = true; startTyping(); }
          break;
        }
        case 'reply':
          // a tool summary is not the authoritative answer — it must not tear
          // down the live stream block the real reply is still filling
          if (!(ev.msg && ev.msg.kind === 'tools')) {
            for (const k of Object.keys(D.streams)) {
              if (D.streams[k].target === target && D.streams[k].who === (ev.msg && ev.msg.author)) delete D.streams[k];
            }
          }
          appendMsg(target, ev.msg);
          // a bot's answer is here: whatever we were waiting on has begun, and
          // the chip stays until the turn's own end
          if (ev.msg && isBot(ev.msg.author)) begun();
          render();
          break;
        case 'turn-end':
          // a finished turn takes its chip, its "stopping…" and its streams
          moveTurn(target, 'end');
          render();
          break;
        case 'turn-dropped':
          // a turn that was waiting and will now never start (the chat was
          // put away under it); a turn already working is not this one
          if (turnOf(target) === 'waiting') { moveTurn(target, 'end'); render(); }
          break;
        case 'error':
          // A turn that is still running keeps its chip: the companion reports
          // a refused file-write (and anything else it survives) as an error
          // event mid-turn and then ends the turn normally. Only an error that
          // arrives with no turn in flight IS the end of one — and the reason
          // replaces any wait outright.
          if (!turnBusy(target)) moveTurn(target, 'end');
          note(target, ev.error || 'the bots hit an error', true);
          break;
      }
    }

    // Optimistic local append so the thread moves the instant the event lands;
    // content.js still refetches /page on `page` events for the truth.
    function appendMsg(target, msg) {
      if (!msg) return;
      const list = msgListFor(target, true);
      if (!list) return;
      // a summoned agent reporting again is the SAME card (store.appendMsg
      // holds the same rule): the working card becomes the report, in place
      if (isAgentCard(msg)) {
        const i = list.findIndex(m => isAgentCard(m) && m.agent.id === msg.agent.id
          && (m.agent.card || 'report') === (msg.agent.card || 'report'));
        if (i >= 0) {
          list[i] = { ...list[i], text: msg.text, agent: msg.agent,
            ...(msg.kind ? { kind: msg.kind } : {}), parent_ts: list[i].parent_ts || msg.parent_ts };
          return;
        }
      }
      if (list.some(m => m.ts === msg.ts && m.author === msg.author)) return;
      list.push(msg);
    }

    Object.assign(D, {
      mount, open, close, toggle, render, setPage, setOrphans, setConn, noteTimeout, setTheme, setWarning, setAuthor,
      setExportMode, setOwner, setProject, setRound, setBlog, blogRoot, blygPublishMoved, pubShowRun,
      // {hosts, pageOwns} — the page's own review UI, and which margin the
      // reader has given this page to. Re-rendered, never remounted: the
      // switch flips in place.
      // {on, threads} — the reader's switch for the on-page track changes and
      // the threads it applies to. Re-rendered in place, like setReviewHost.
      setTrackChanges: tc => {
        const key = () => TC.on + '|' + TC.threads.join(',') + '|' + TC.approx.join(',');
        const before = key();
        Object.assign(TC, tc || {});
        TC.threads = (TC.threads || []).slice();
        TC.approx = (TC.approx || []).map(String);
        if (before !== key()) render();
        return D;
      },
      trackChangesOn: () => !!TC.on,
      setReviewHost: rh => {
        Object.assign(RH, rh || {});
        if (standDown() && D.pending) cancelNew();   // takes render() with it
        else render();
        return D;
      },
      // What the FILE says, on a PDF: how many comments are in it, how many of
      // those this page has not taken in, and whether this document can be
      // written back out. content.js recomputes all three from the record on
      // every load, so the card comes down by itself the moment the last one
      // is imported. A `dismissed` card stays dismissed for this tab.
      setPdfAnnots: p => {
        Object.assign(PDF, {
          total: Math.max(0, Number((p && p.total) || 0)),
          pending: Math.max(0, Number((p && p.pending) || 0)),
          canExport: !!(p && p.canExport),
        });
        render();
        return D;
      },
      pdfAnnots: () => ({ total: PDF.total, pending: PDF.pending,
                          canExport: PDF.canExport, dismissed: PDF.dismissed,
                          busy: PDF.busy, err: PDF.err,
                          out: PDF.out ? { ...PDF.out } : null }),
      // observable for the harness: is Discuss's margin off on this page?
      standingDown: () => standDown(),
      // …and the Comments pill row: which pill is on, the counts on the pills,
      // and which threads are held under a pill they no longer fit
      commentPillNow: () => D.commentPill,
      pickCommentPill: p => { const ok = setCommentPill(p, 'choose'); render(); return ok; },
      commentPillCounts: () => pillCounts((D.page && D.page.threads) || []),
      heldThreads: () => Object.keys(D.pillHolds).filter(id => D.pillHolds[id] === 'held'),
      // …and how a live answer lands: the reader's setting, and how much of
      // each live stream is actually on screen right now (the drain's own
      // state, which is the only way to see the effect from outside).
      // which thread a Send is holding in view, if any (observable for the
      // harness; the reader sees it as the spotlight that does not move)
      held: () => D.hold,
      typing: () => D.typeMode,
      setTyping: m => { setTyping(m); return D; },
      streamState: () => Object.keys(D.streams).map(k => ({
        key: k, who: D.streams[k].who, target: D.streams[k].target,
        got: D.streams[k].text.length, shown: Math.min(D.streams[k].shown || 0, D.streams[k].text.length),
      })),
      // "make a question of this" — from the pill (no thread; content.js is
      // holding the passage) or from a card head. Observable for the harness
      // as the note it leaves and the count on the header's door.
      makeQuestion: (threadId, extra) => doMakeQuestion(threadId || '', extra || {}),
      questionState: () => ({ busy: D.questions.busy, note: D.questions.note,
                              due: D.questions.due, made: { ...D.questions.made },
                              revised: { ...D.questions.revised },
                              threads: { ...D.questions.threads } }),
      beginNew, cancelNew, showSel, hideSel, onEvent, focus, scrollToThread, note,
      // the feed icon's first-use question (content.js asks when the background says "choose")
      openReaderChooser, readerChooserOpen: () => popIs('reader'),
      // the page's own C/S/A while the microphone records (content.js): stop
      // it, wherever the focus went. True when there was a recording to stop.
      stopDictation: () => micStop('finish'),
      dictation: () => ({ mode: MIC.mode, target: MIC.target }),
      // what the last dictation into a box produced, for the harness
      dictationOf: target => { const r = dictOf(target); return r ? { ...r } : null; },
      // a proposal's preview on the page, clicked: its card, scrolled to and
      // flashed
      focusSuggestion,
      // …and its Accept / Reject on the page (content.js, the rendered
      // preview): the card's own buttons, pressed — same busy state, same note
      answerSuggestion: (yes, target, ts, id) => doSuggest(yes ? 'sg-yes' : 'sg-no', target, ts, id),
      // the overlap chooser: content.js decides there IS an overlap, the drawer
      // names the threads and does the choosing
      showPicks, hidePicks, picksOpen, choosePick,
      // ---- bubbles ---------------------------------------------------------
      // `bubbleClick` is the fork in front of content.js's one road to the
      // panel: it answers true when it has handled the click on a highlight,
      // and false when the reader's setting (or an open panel) means the panel
      // is still the answer. Everything else here is for content.js's own
      // dismissals and for the harness.
      bubbleClick, showBubble, hideAllBubbles,
      // `hideBubble()` with no id is the front-most one, which is what Esc
      // means; with an id it is that one and only that one
      hideBubble: id => hideBubble(id),
      fanBubble: id => fanBubble(id),
      raiseBubble: id => { raiseBubble(id); return D; },
      bubbleOpen: () => bubbleOpen(),
      bubblesOn: () => bubblesOn(),
      setBubbles: mode => { setBubbles(mode); return D; },
      // every open bubble, OLDEST FIRST — which is also back-to-front, so the
      // last of them is the one on top
      bubbleList: () => B.open.slice(),
      // What one bubble is doing, for a test that cannot read a shadow root's
      // geometry any other way: whether it is up, where it is, how big, whether
      // the reader has moved or sized it, and where its connector's two ends
      // are (`to` is the mark end, which is the end with the head on it).
      // With no id: the front-most one, so a caller that has only ever opened
      // one need not name it.
      bubbleState: id => {
        const who = id || frontBubble();
        const box = bubbleEl(who);
        const r = box ? box.getBoundingClientRect() : null;
        const c = B.conn[who];
        return {
          on: bubblesOn(), open: !!box, thread: box ? who : '',
          count: B.open.length, front: frontBubble(),
          z: box ? Number(box.style.zIndex || 0) : 0,
          fanned: bubFanned(who), moved: bubPlace(who) === 'theirs', placed: !!B.off[who],
          place: bubPlace(who),
          sized: !!B.size[who],
          offset: B.off[who] ? { ...B.off[who] } : null,
          size: B.size[who] ? { ...B.size[who] } : null,
          pip: !!(box && box.querySelector('.bpip') && !box.querySelector('.bpip').hidden),
          scrollTop: box && box.querySelector('.bbody') ? box.querySelector('.bbody').scrollTop : 0,
          rect: r ? { left: r.left, top: r.top, width: r.width, height: r.height } : null,
          conn: c ? { from: { x: c.x1, y: c.y1 }, to: { x: c.x2, y: c.y2 } } : null,
        };
      },
      openModels, closeModels, setWidth: w => applyWidth(w),
      showPages, showThreads, refreshPages,
      // the companion's record of this page's turns (GET /page `turns`):
      // content.js samples turnAsk() before the request and hands both back
      setTurns, turnAsk: () => D.turnClock,
      // where one chat's turn stands (TURN_MODES) — the harness and tests read it
      turnMode: target => turnOf(target == null ? PAGE_TARGET : target),
      // Whether a ```python block may be run from here: the companion's answer
      // to GET /run (owner, and not switched off). False until it has said so,
      // and false for ever for a guest — the button is not drawn at all.
      // (a METHOD named canRun would clobber the flag itself — see `opened`)
      setCanRun: on => { D.canRun = !!on; render(); return D; },

      // ---- styles, late ---------------------------------------------------
      // The repair for a <link> that failed or never answered: content.js
      // fetches drawer.css as TEXT and hands it over. Also the way a drawer
      // that refused to mount (no url at all) gets a second chance.
      setCssText(text) {
        const css = typeof text === 'string' ? text.trim() : '';
        if (!css) return D;
        opts.cssText = css;
        if (!D.mounted) { mount(); return D; }
        if (styleGate && styleGate.ready) return D;   // the link won the race
        try {
          const st = document.createElement('style');
          st.setAttribute('data-bfp-css', 'text');
          st.textContent = css;
          D.shadow.insertBefore(st, D.shadow.firstChild);
        } catch (_) { return D; }
        if (styleGate) styleGate.ok();
        return D;
      },
      // is anything on screen allowed to be? (the harness asserts on it)
      stylesReady: () => !!(styleGate && styleGate.ready),

      // ---- the extension went away ---------------------------------------
      // An orphaned content script cannot fetch, cannot message and cannot
      // recover; only reloading the tab puts a live one back. So the drawer
      // stops fighting the page for its host, says the one line where the
      // "companion offline" card would be — the companion is fine, this tab is
      // not — and, if it never got its styles, takes itself off the page
      // rather than sit there as raw text over somebody's reading.
      contextLost() {
        pushPage(false);   // the page is never left narrowed by a drawer that can no longer put it back
        setConn('unload');
        try { if (detachWatch) detachWatch.disconnect(); } catch (_) { /* gone already */ }
        try { if (headWatch) headWatch.disconnect(); } catch (_) { /* gone already */ }
        detachWatch = headWatch = detachRoot = headRoot = null;
        if (D.mounted && !(styleGate && styleGate.ready)) {
          try { D.host.remove(); } catch (_) { /* not on the page anyway */ }
          D.mounted = false;
          return D;
        }
        if (D.mounted) { paintConn(); render(); }
        return D;
      },
      // One Esc, one layer. content.js's document-level handler asks this
      // first, so a lightbox closes instead of the whole drawer.
      // Esc typed into a message being edited inside a bubble: the edit is
      // the innermost layer, so it is cancelled and the bubble stays up.
      // content.js asks this before it takes the front bubble down (its
      // document listener runs first, and only sees the shadow host as the
      // target — so the real one is read off the composed path).
      cancelBubbleEdit: (ev) => {
        // the root is closed, so a listener outside it sees only the host in the event's path: the focused element is read from inside
        const t = D.mounted ? D.shadow.activeElement : null;
        const ed = t && t.closest && t.closest('.bubble .composer[data-target="__edit__"]');
        if (!ed || editMode(D.edit) !== 'open') return false;
        escUsed.add(ev);
        cancelEdit();
        return true;
      },
      escape: (ev) => {
        // innermost layer first: the overlap chooser sits over the page, above
        // even a lightbox in the reader's attention, and closing it must not
        // take the drawer with it
        if (micCancel()) { if (ev) escUsed.add(ev); return true; }
        if (picksOpen()) { hidePicks(); return true; }
        // …then a bubble, which is over the page in the same way and is only
        // ever up while the panel is shut
        if (bubbleOpen()) { hideBubble(); return true; }   // the front-most one
        // …then the /help popup, which is a layer over the drawer. The same
        // key then reaches the drawer's own listener with nothing left open,
        // which would close the drawer — so the event is marked as used up.
        if (popIs('help')) { closeHelp(); if (ev) escUsed.add(ev); return true; }
        // …then the Publish-as-blyg dialog (closing it leaves the run where it is; the companion keeps it)
        if (D.pub.view !== 'closed' && pubGo('closed', { error: '' })) { if (ev) escUsed.add(ev); return true; }
        if (!D.light) return false; closeLight(); return true;
      },
      // the library's record, handed in the way setPage hands the page's
      setLibrary: page => {
        // a cleared (or first) library conversation opens on its newest stretch
        if (!page || !D.library.page) moveMsgWindow(LIBRARY_TARGET, 'reset');
        D.library.page = page || null;
        if (D.view === 'pages') renderLibrary();
      },
      refreshLibrary: () => { if (D.view === 'pages') loadLibrary(); },
      libraryTarget: () => LIBRARY_TARGET,
      // how long a link lasso's "attached …" line stays (the harness holds it
      // still for a screenshot)
      lassoDoneMs: ms => { if (ms > 0) lassoDoneMs = ms; return lassoDoneMs; },
      // Where the companion is, learned from the background worker after the
      // drawer already exists (the `hello` that wakes a page can land either
      // side of create()). Repaint, because a /files/ link already drawn was
      // drawn relative and would open nowhere.
      setFilesBase: base => {
        const b = String(base || '').replace(/\/+$/, '');
        if (!b || b === FILES_BASE) return D;
        FILES_BASE = b;
        if (D.mounted) render();
        return D;
      },
      isOpen: () => D.opened,
      setLayout,
      layoutNow,
      isPagesOpen: () => D.view === 'pages',
      // Where the reader is inside the drawer, for a page that is about to
      // reload itself (content.js reloadForArtifact): the tab and each pane's
      // scroll offset. restoreScroll applies them now and again after the
      // record has loaded and painted, which moves the panes under them.
      currentTab: () => D.tab,
      scrollState: () => (D.mounted ? { comments: D.el.comments.scrollTop, chat: D.el.chat.scrollTop } : { comments: 0, chat: 0 }),
      restoreScroll: s => {
        if (!s) return D;
        const put = () => {
          if (!D.mounted) return;
          if (s.comments != null) D.el.comments.scrollTop = s.comments;
          if (s.chat != null) D.el.chat.scrollTop = s.chat;
        };
        put(); setTimeout(put, 250); setTimeout(put, 900);
        return D;
      },
      // Is anything on this page waiting on the bots? content.js polls the
      // record while this is true — a wait is exactly the state a lost event
      // strands, and the only one worth spending requests on.
      // how many events were thrown out because handling them threw — 0 in a
      // healthy session, and the harness asserts on it
      eventErrors: () => D.badEvents || 0,
      isWaiting: () => turnsIn('waiting', 'working', 'stopping', 'lost').length > 0
        || Object.keys(D.outbox).some(k => (D.outbox[k] || []).some(e => e.state === 'sending')),
    });
    return D;
  }

  const api = {
    create, authorColor, isBot, HINT, PAGE_TARGET,
    isResolvedThread, isInsertionThread,                    // content.js + test/collapse.test.mjs
    threadStatus, threadStage, threadMark, stagePaint,      // content.js + test/status.test.mjs
    THREAD_STAGES, THREAD_MARKS, THREAD_MOVES, threadMove,  // test/status.test.mjs
    setThreadStage, threadStatusFields, restoreThreadStatus, setThreadOrphaned,  // content.js
    POPOVERS, ACT_MODES, ACT_MOVES, actMove, canActMove,    // test/drawermodes.test.mjs
    LOAD_MODES, LOAD_MOVES, loadMove, canLoadMove,
    OUTBOX_STATES, OUTBOX_MOVES, moveOutbox, canOutboxMove,
    THREAD_REQS, threadReqMove,
    THREAD_KINDS, threadKind, COMMENT_PILLS, PILL_LABEL, pillFits, HOLD_STATES, holdMove, // test/drawermodes.test.mjs
    LINE_TONES, setLine,
    renderMarkdown, clampWidth, W_DEFAULT, W_MIN, W_MAX,
    cssPlan, makeStyleGate, CSS_WAIT_MS,                     // test/styles.test.mjs
    // pure, for the node tests — no DOM, no KaTeX
    scanMath, protectMath,                                  // test/math.test.mjs
    diffTokens, wordDiff, richHtml,                         // test/math.test.mjs (suggestion cards)
    msgUnits,                                               // test/collapse.test.mjs
    nestMsgs, agentStatus, isAgentCard,                     // test/collapse.test.mjs (summoned agents)
    msgWindowPlan, msgWindowMove, msgWindowMode,            // test/collapse.test.mjs (the message window)
    MSG_WINDOW, MSG_STEP, MSG_WINDOW_MODES, MSG_WINDOW_MOVES,
    editMove, editMode, isEditOf, EDIT_MODES, EDIT_MOVES,   // test/editbox.test.mjs
    newChatMove, NEWCHAT_MODES, NEWCHAT_MOVES,              // test/modes.test.mjs
    rowEditMove, rowEditMode, ROW_EDIT_MODES, ROW_EDIT_MOVES, // test/modes.test.mjs
    bubbleHowMove, BUB_PLACES, BUB_STACKS, BUB_HOW_MOVES,   // test/modes.test.mjs
    imeMove, imeMode, composingKey, IME_MODES, IME_MOVES,   // test/compose.test.mjs
    footMove, footMode, FOOT_MODES, FOOT_MOVES,             // test/footkeep.test.mjs
    turnMove, turnMode, turnPlan, canTurnMove, TURN_MODES, TURN_MOVES, TURN_LOST_TEXT, // test/turnmode.test.mjs
    mentionToken, mentionCandidates,                        // test/mentions.test.mjs
    slashToken, slashCandidates, SLASH_COMMANDS,            // test/mentions.test.mjs
    FALLBACK_COMMANDS, pluginCommands, helpGroups, mentionHint, HELP_CMD, // test/mentions.test.mjs
    tagHue,                                                 // test/tags.test.mjs
    splitEnvelopes, agentOf,                                // test/envelope.test.mjs
    splitMore, stripMore, MORE_MARK,                        // test/more.test.mjs
    whereParts, nthWord, whereText,                        // test/where.test.mjs
    routeWordOf, KINDS, KIND_NAME,                          // test/mentions.test.mjs
    pickAudioMime, dataUrlPayload, blobToBase64, spliceDictation, micErrorText, MIC_TYPES, // test/mic.test.mjs
    ROOT_ANSWERS, rootAnswer, setRootAnswer,               // content.js + test/workspace.test.mjs
  };
  root.BFPDrawer = api;
  // classic script everywhere it matters; the require() is only so the math
  // tokenizer can be unit-tested in node, as adapters.js already is
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
