#!/usr/bin/env node
// Companion server for the Botference Web Annotator browser extension.
// Holds the annotations (store.mjs), drives the bots (chat.mjs), exports to
// Obsidian (export.mjs) and streams live turn events to the extension's
// background service worker over WS (SSE as fallback).
//
// Loopback only by default, no auth, no CORS headers: every request comes from
// the extension's background worker, which bypasses CORS. Any web page open in
// the browser can also aim a request at 127.0.0.1:4189, so a request whose
// Origin header names another website is refused (hosted.mjs originVerdict).
//
// --hosted opens the same server to other people over a tunnel (see
// hosted.mjs): password gate + HMAC cookie for browsers, bearer token for the
// remote extension, CORS answered, and a server-rendered reading room at
// /pages and /p/<pageKey> for collaborators with no extension at all.
// Localhost stays the owner and stays unauthenticated.
//
// Run:    node frontends/plugin/server.mjs
// Flags:  --no-agents   never spawn the bridge (annotations still work)
//         --hosted      shared-URL mode; requires PLUGIN_PASSWORD (unless PLUGIN_GUESTS=off)
// Env:    PORT, BOTFERENCE_PROJECT_ROOT, BOTFERENCE_HOME,
//         PLUGIN_PASSWORD (hosted: the shared password),
//         PLUGIN_OWNER_PASSWORD (hosted, optional: signs the owner in remotely),
//         PLUGIN_GUESTS (hosted: on (default) | off — off lets the owner alone sign in),
//         PLUGIN_BRIDGE_CMD (tests: JSON argv array replacing the python bridge),
//         SSE_HEARTBEAT_MS (default 15000: idle event-stream keep-alive),
//         PLUGIN_DECISION_DEBOUNCE_MS (default 100: decision-log write settle),
//         PLUGIN_EXTENSION_IDS (optional, comma list: pin which chrome-extension
//           ids may call; unset = any extension), PLUGIN_PUBLIC_HOSTNAMES
//           (optional, comma list: extra public names whose pages may call)
// the active profile's dirs, before any other module reads process.env
import { PROFILE } from './profile-env.mjs';
import * as profiles from '../shared/profiles.mjs';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { attachWs } from '../review/ws.mjs';
import { createHubLive, HUB_LIVE_PATH } from './hub-live.mjs';
import { cohereStatus } from '../shared/cohere-transcribe.mjs';
import * as store from './store.mjs';
import { createChat, hasMention, priorMsgs, commentsDigest, routePrefix, stickyRoute } from './chat.mjs';
import { createPool } from './pool.mjs';
import { exportPage, exportMode, logExportedPaper } from './export.mjs';
import { renderTarget, studioLeftOut } from './studio-paste.mjs';
import { quoteStyleOf, commentOrderOf, agentStyleOf, calloutTypeOf, RESPONSE_MODES, canRespond } from './note-quotes.mjs';
import { gapAgentOf, gapStyleOf, gapExportOf, OWNER_TYPED, ownerTyped, buildGaps, withInstruction, MSG_CHANNELS, askForGap, gapMove, canGapMove,
  GAP_LIMITS, forGuest } from './tkgaps.mjs';
import { runOneShot, codexJail, claudeJail, CLAUDE_FETCH_RULES_VERSION, CODEX_FIGURES_OFF_SAY } from './oneshot.mjs';
import { validateTkRead, tkCapsFor, ownerHosts, capsParts, FIGURE_CHANNELS } from './tk-read.mjs';
import { checkGrant, asksForFigure, figureRefusalSay, figureDirs, figureNameTaken, essayNameFor } from './tk-figures.mjs';
import { execFor, grantForRun } from './tk-exec.mjs';
import { readFigure, figureHeaders, imageHeaders } from './tk-figure-serve.mjs';
import { loadCatalogue } from './tk-links.mjs';
import { spawn as spawnChild, execFileSync } from 'node:child_process';
import { loadHostedAuth, createAccess, AccessConfigError, connectionRecord, connectionLive, verdictOfRequest } from './access.mjs';
import { createHosted, hostedPeopleOf, isLocalDirect, sanitizeHandle, originVerdict, sourceRefusal, corsFor, hostVerdict, hostRefused, pageCsp, newNonce } from './hosted.mjs';
import { pageView, pagesView, articleView, quizView } from './views.mjs';
import * as questions from './questions.mjs';
import { sanitizeArticle, BOOK_SNAPSHOT_MAX } from './sanitize.mjs';
import * as run from './run.mjs';
import * as keys from '../shared/keys.mjs';
import { transcribeRequest, whisperStatus } from '../shared/transcribe.mjs';
import * as beacon from './beacon.mjs';
import * as workspace from './workspace.mjs';
import * as blog from './blog.mjs';
import * as drafts from './draft.mjs';
import * as authoring from './authoring.mjs';
import * as projectNetwork from './project-network.mjs';
import * as suggest from './suggest.mjs';
import * as preview from './preview.mjs';
import * as scratch from './scratch.mjs';
import { createRebuilder } from './rebuild.mjs';
import * as publish from './publish.mjs';
import { createPublisher, RUN_FINISHED, RUN_LIVE } from './blyg-run.mjs';
import { createQueue, OPEN_STATES as OPEN_QUEUE_STATES } from './blyg-queue.mjs';
import { listPosts, readPost, readPostPrompts } from './hub-posts.mjs';
import { readLinkKey } from './hub-link.mjs';
import { createHubLink, HUB_LINK_REPLIES_FILE, HUB_COMPOSE_TITLE, composeUrlOf, blocksOf as hubBlocksOf } from './hub-link.mjs';
import { createLibrary, PUT_AWAY } from './hub-library.mjs';
import { createCovers } from './library-cover.mjs';
import { createLibraryNotes } from './library-notes.mjs';
import { createLibraryNote } from './library-note.mjs';
import { createLibrarySpace } from './library-space.mjs';
import { createClipper } from './clip.mjs';
import { validateClippings, listClippings, findClipping, passageInClipping, passageOfClipping, clippingPublishable, bodyText, wholeOf, carryPlace } from './clippings.mjs';
import { createSpeech } from './hub-speech.mjs';
import { createImages } from './hub-image.mjs';
import { secretsDir } from '../shared/secrets.mjs';
import { validateHome, storable, minimalEnv } from './blyg-home.mjs';
import { blygHomePage } from './blyg-home-page.mjs';
import { blygRequestRefusal } from './blyg-request.mjs';
import { DEFAULT_TEMPLATE, DEFAULT_ESCAPE, LIMITS as BLYG_NOTE_LIMITS } from './blyg-note.mjs';
import { DEFAULT_FILENAME, DEFAULT_CONFIRM, CONFIRMS } from './blyg-home.mjs';
import * as sites from './sites.mjs';
import { notePaperSaved, createSourceQueue, sourcePolicy as paperSourcePolicy } from './paper-source.mjs';
import * as collateral from './collateral.mjs';
import * as lasso from './lasso.mjs';
import * as checks from './checks.mjs';
import * as handoff from './council-handoff.mjs';
import * as ownership from './ownership.mjs';
import * as figedits from './figedits.mjs';
import * as blygMod from './blyg.mjs';
import * as followingMod from './following.mjs';
import * as inboxMod from './following-inbox.mjs';
import { holdPost, hubInfoOf, mayRead } from './hubread.mjs';
import * as hubTheme from './hubtheme.mjs';
// a figure-editor batch already routed: its answer, so a retry writes nothing
const fteRouted = new Map();
import * as turnwatch from './turnwatch.mjs';
import { createRequire as ownRequire } from 'node:module';
// anchor.js's plainOf: the page's words for a stretch of markdown (ownership
// markers and the ✎ prose matcher speak the page's words, as collateral.mjs does)
const { plainOf: pagePlainOf } = ownRequire(import.meta.url)('./extension/anchor.js');

const PLUGIN = path.dirname(fileURLToPath(import.meta.url));
// Write-scope changes require a companion restart, so a live conversation
// cannot migrate between two children that both own its session file.
const AUTHORING_ROOT = String(store.readConfig().blog_authoring_root || '');
// The article view's scripts. anchor.js is the extension's own file, served
// unchanged: the phone must anchor by exactly the code the Mac anchors by, or
// a highlight made in one place would not be found in the other.
const ASSETS = {
  'anchor.js': path.join(PLUGIN, 'extension', 'anchor.js'),
  'reader.js': path.join(PLUGIN, 'reader.js'),
};
// The braid, which is already the extension's toolbar icon: the hosted views
// wear the same mark as the drawer they are the other half of. 128px because a
// favicon is asked for once and then cached, and a bookmark bar wants it sharp.
const FAVICON = path.join(PLUGIN, 'extension', 'icons', 'icon128.png');
const PORT = Number(process.env.PORT || 4189);
const NO_AGENTS = process.argv.includes('--no-agents');
const HOSTED = process.argv.includes('--hosted');
// HOSTED_AUTH: how a hosted companion knows who is asking (password | access | either; access.mjs). Read once, here.
let HOSTED_AUTH = 'password';
let ACCESS_CFG = null;
if (HOSTED) {
  try {
    const got = loadHostedAuth({ ownerHandle: store.readConfig().author });
    HOSTED_AUTH = got.mode;
    ACCESS_CFG = got.config;
  } catch (e) {
    if (!(e instanceof AccessConfigError)) throw e;
    console.error(`--hosted: ${e.message}`);
    process.exit(1);
  }
}
const access = ACCESS_CFG ? createAccess(ACCESS_CFG) : null;
// HOSTED_PEOPLE: who may sign in (hosted.mjs), from PLUGIN_GUESTS (on | off), read once, here; an unknown value refuses to start
const HOSTED_PEOPLE_SETTING = (() => {
  if (!HOSTED) return 'owner-and-guests';
  const got = hostedPeopleOf(process.env);
  if (got.error) { console.error(`--hosted: ${got.error}`); process.exit(1); }
  return got.people;
})();
if (HOSTED && HOSTED_AUTH !== 'access' && HOSTED_PEOPLE_SETTING === 'owner-and-guests' && !process.env.PLUGIN_PASSWORD) {
  console.error('--hosted requires PLUGIN_PASSWORD to be set, e.g.  PLUGIN_PASSWORD=… botference plugin --hosted');
  console.error("(or use 'botference plugin --share', which generates one and opens a tunnel for you; or PLUGIN_GUESTS=off for the owner alone)");
  process.exit(1);
}
// identity, auth and the guest-agent budget all live in one place
const hosted = createHosted({
  hosted: HOSTED,
  // guests' grants are a machine setting: the companion's own folder, not the profile's history
  dir: store.BASE_DIR,
  ownerHandle: () => store.readConfig().author,
  password: process.env.PLUGIN_PASSWORD || '',
  ownerPassword: process.env.PLUGIN_OWNER_PASSWORD || '',
  authMode: HOSTED_AUTH,
  // the names Access collaborators appear under: a password guest may not take them (hosted.mjs identity)
  reservedHandles: () => (ACCESS_CFG ? [...ACCESS_CFG.people.values()].flatMap(p => (p.handle ? [p.handle, p.alt] : [])) : []),
  people: HOSTED_PEOPLE_SETTING,
});
// owner-only in password mode: the owner password is the only way in, so there must be one
if (HOSTED && HOSTED_AUTH !== 'access' && HOSTED_PEOPLE_SETTING === 'owner-only' && !hosted.ownerPassword()) {
  console.error('--hosted with PLUGIN_GUESTS=off needs an owner password (PLUGIN_OWNER_PASSWORD, or the review hub\'s shared one), and none could be found');
  process.exit(1);
}
const NO_GRANT_REASON = "the owner hasn't granted you bot access";
// …and when the owner's grants (or the daily count) file is damaged: the bots
// are off for guests until the owner fixes it, and nobody's file is rewritten
const GRANTS_UNREADABLE_REASON = "bot access for guests is paused: the owner's access settings can't be read right now";
const AGENTS_OFF_REASON = 'agents are off on this companion';
const AGENTS_OFF_ERROR = "agents are off — restart 'botference plugin' with claude/codex CLIs available";
const UNCONFIRMED_REASON = 'this page is in a council folder you have not confirmed yet';
const UNCONFIRMED_ERROR = 'confirm the council folder in the drawer before the bots can join this page';
const BLOG_UNCONFIRMED_REASON = 'this page is served from a repo you have not confirmed yet';
const BLOG_UNCONFIRMED_ERROR = 'confirm the blog repo in the drawer before the bots can edit this draft';
const HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS) || 15000;
const JSON_HEAD = { 'content-type': 'application/json', 'cache-control': 'no-store' };
// AN HTML VIEW of the companion's own origin (the reading room, the list, the memorizer, sign out): always with hosted.mjs pageCsp and
// this response's nonce, so only the page's own nonced <style> and <script> apply (review item 1). The views connect back over the
// WebSocket (connect-src 'self'), show the owner's figures and images (img-src 'self' https: data:), and post their forms to themselves.
const viewHead = (nonce, html, extra = {}) => ({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  'content-security-policy': pageCsp(nonce, { forms: /<form\b/i.test(html), img: "'self' https: data:", connect: "'self'", ...extra }) });
// THE HEADERS OF A STORED FILE. Anything whose bytes come from disk (the workspace's files, a run's figures, the owner's theme files) is
// whatever somebody put there: a prompt-injected bot, a script in a site's sources. Served on the companion's own origin it would run
// as the companion's own page, which is TRUSTED (hosted.mjs sourceVerdict) and may POST. So it is served inert: `sandbox` (no scripts,
// and an opaque origin whose requests say Origin: null, which are foreign), no sniffing into another type, and what is not a known
// type as a download. A PDF is not given the sandbox (the browser's viewer does not run inside one, and its script never runs at our
// origin); it is still not sniffed. Routes: GET /files/, GET /run-figure, GET /hub/theme/. (GET /a/ is the companion's own page over a
// sanitized snapshot, with its own CSP; the other file reads answer JSON, never the bytes.)
const storedFileHead = (mime, extra = {}) => ({
  'content-type': mime, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  ...(mime === 'application/pdf' ? {} : { 'content-security-policy': 'sandbox' }),
  // an unknown type, and a PDF (which is not sandboxed: a bot-written one opened at our own address could submit a form with the cookie), is a download
  ...(mime === 'application/octet-stream' || mime === 'application/pdf' ? { 'content-disposition': 'attachment' } : {}),
  ...extra,
});
// article_text rides along with mentions, and a .docx may ride with them too —
// base64 of an 8MB document is ~11MB of request body, so the wire limit sits
// above the document limit, not at it
const DOCX_MAX = 8 * 1024 * 1024;
const BODY_MAX = 12 * 1024 * 1024;
// …and POST /snapshot's: a book's whole text (sanitize.mjs BOOK_SNAPSHOT_MAX, 24 MiB) in a JSON body
const SNAPSHOT_BODY_MAX = 40 * 1024 * 1024;
// One rendered page, PNG or JPEG. A text page at 1700px is a few hundred KB
// and a page of photographs is a couple of megabytes; 4 MB is well clear of
// both and well under the wire limit, which base64 inflates by a third.
const PAGE_IMAGE_MAX = 4 * 1024 * 1024;
// the author's LaTeX for a saved arXiv paper, fetched one paper at a time with a gap between (paper-source.mjs)
const paperQueue = createSourceQueue({});
const pngLike = b => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
const jpegLike = b => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff;

// --- one companion per workspace: pid lock (same pattern as the council) ---
const lockFile = path.join(store.ROOT, '.botference', 'plugin-web.lock');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
function acquireLock() {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  if (fs.existsSync(lockFile)) {
    let l = null;
    try { l = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { }
    if (l && l.pid !== process.pid && alive(l.pid)) {
      console.error(`another Discuss companion is attached to this workspace (pid ${l.pid}) — close it first`);
      process.exit(1);
    }
  }
  fs.writeFileSync(lockFile, JSON.stringify({ frontend: 'plugin-web', pid: process.pid, started: new Date().toISOString() }));
  process.on('exit', () => { try { fs.unlinkSync(lockFile); } catch { } });
}

// --- live events --------------------------------------------------------
const sseClients = new Set();
const wsClients = new Set();
// WHO IS LISTENING. A client's standing is recorded when it connects, one of STANDINGS (the owner/guest notion hosted.mjs has always had:
// hosted.isOwner), and an event is delivered by ONE function that knows it. An event about a page only the owner may see (a page the
// Hub made: hubread.mjs visibilityOf) reaches owner clients only: a guest's socket must not learn that page's address, or what was
// said on it. Events about no page (models, blog sites) and about ordinary pages go to everyone, as before.
export const STANDINGS = Object.freeze(['owner', 'guest']);
const standingOf = new WeakMap();
// ...as a RECORD (access.mjs connectionRecord): the standing and, for a client let in by an Access token, the moment that token
// expires. A connection never outlives its token: an event is delivered only to a live record, and the heartbeat closes the rest.
const standingFor = req => connectionRecord(hosted.isOwner(req) ? 'owner' : 'guest',
  hosted.authMode === 'password' ? Infinity : (verdictOfRequest(req).expiresAt ?? Infinity));
// the page an event is about, by any field a page can be named in
const eventNames = ev => [ev.url, ev.page_url, ev.page_key, ev.key, ev.page].filter(v => typeof v === 'string');
// Events that are the owner's alone whatever page they name: the state of a Publish-as-blyg run (blyg-run.mjs) says
// what the owner is about to put on their site. A guest's SSE and WebSocket never carry them.
export const OWNER_ONLY_EVENTS = Object.freeze(['blyg-publish']);
const ownerOnlyEvent = ev => OWNER_ONLY_EVENTS.includes(ev && ev.type) || namesOwnerOnlyPage(eventNames(ev));
export const mayHear = (standing, hush) => !hush || standing === 'owner';
// `hush` is decided from the page's record when the event is made; a caller whose act REMOVES the record decides it first and passes it
// in, because once the record is gone nothing can tell what it was
function broadcast(ev, hush = ownerOnlyEvent(ev)) {
  const json = JSON.stringify(ev);
  // a guest's copy carries no gap (tkgaps.forGuest)
  const guestEv = forGuest(ev);
  const guestJson = guestEv === ev ? json : JSON.stringify(guestEv);
  const t = Date.now();
  const as = r => (r.standing === 'owner' ? json : guestJson);
  for (const res of sseClients) { const r = standingOf.get(res); if (connectionLive(r, t) && mayHear(r.standing, hush)) res.write(`data: ${as(r)}\n\n`); }
  for (const ws of wsClients) { const r = standingOf.get(ws); if (connectionLive(r, t) && mayHear(r.standing, hush)) ws.send(as(r)); }
}
// The one Publish-as-blyg run this companion can have (blyg-run.mjs). Its record is a file next to the pages, so a
// restart finds it and marks it interrupted; its events go to owner clients only (OWNER_ONLY_EVENTS).
let blygQueue = null;
const blygPublish = createPublisher({
  file: path.join(store.DIR, 'blyg-publish-run.json'),
  // every move of the run is heard by the publish queue (it starts the next entry when a run ends)
  // …and when a run ends the site is free again: the notes comments that were waiting for it (library-notes.mjs flushAll) are tried now, not on a timer
  onMove: (run, from) => {
    if (blygQueue) blygQueue.onMove(run, from);
    if (RUN_FINISHED.includes(run && run.mode)) Promise.resolve(hubLibraryNotes.flushAll()).catch(e => console.warn(`[library-notes] flush: ${String((e && e.message) || e).slice(0, 120)}`));
  },
  readConfig: () => store.readConfig(),
  readPage: url => store.readPage(url),
  savePage: page => store.savePage(page),
  broadcast: ev => broadcast(ev),
  // a Library note's publish (blyg-run startLibrary) reads its text from the notes module, and tells it when the post is live
  libraryNotes: () => hubLibraryNotes,
  // a new version's one changelog line, from the cheap Claude one-shot (no tools; only the two texts of the post in the prompt)
  // is a link in a new post's words a Blygger post? The page checker (guarded fetches; nothing when checks are off), as for any page
  detectLink: url => (blygChecksOn() ? blygChecker.check(url, null) : Promise.resolve(null)),
  askChangelog: ({ prompt, model, timeoutMs }) => (NO_AGENTS ? Promise.resolve(null)
    : runOneShot('claude', prompt, { model, timeoutMs, ...oneshotOverride() })),
});
// THE PUBLISH QUEUE (blyg-queue.mjs): every press is accepted at once and handed to the one runner above in order. A file beside
// the run record; read after the run record, so an interrupted run is known when the queue resumes.
blygQueue = createQueue({
  file: path.join(store.DIR, 'blyg-publish-queue.json'),
  publisher: blygPublish,
  readPage: url => store.readPage(url),
  confirmNow: () => { const v = validateHome(store.readConfig().blyg_home); return v.ok ? v.settings.confirm : ''; },
  // another publish holds the site: its publisher's lock file is in the work tree's .git (blyg-publish's one-run-at-a-time lock)
  siteBusy: () => { const v = validateHome(store.readConfig().blyg_home); return v.ok && !!v.settings.top && fs.existsSync(path.join(v.settings.top, '.git', 'blyg-publish.lock')); },
  broadcast: ev => broadcast(ev),
});
// --- the review's decision log, kept in step ------------------------------
//
// A decision was just made on this page — a thread filed, a thread deleted, a
// strikeout minted, renoted or adopted, a suggestion accepted or turned down —
// so the log the bots read (store.writeDecisionLog) is now one line out of
// date. Regenerated WHOLE rather than patched, because it is nothing but a
// serialization of the record and a patch would be a second implementation of
// the same truth.
//
// DEBOUNCED, and the reason is Accept all: one click applies a stack of cards
// and would otherwise rewrite the same file once per card. A trailing timer
// per page collapses a burst into one write, and the record is re-read when it
// fires so what lands is the state as it finally settled, never a stale copy
// captured at the first event. The write is skipped entirely when the content
// has not moved, so a burst that changed nothing costs nothing.
//
// This is belt and braces: the log is ALSO written at the front of the turn
// queue (chat.mjs planSteps), which is what guarantees a turn never names a
// stale file. What this adds is freshness for a bot reading the file DURING a
// long turn of its own, and a file on disk that matches the drawer.
const DECISION_DEBOUNCE_MS = Number(process.env.PLUGIN_DECISION_DEBOUNCE_MS || 100);
const decisionTimers = new Map();
function noteDecisions(page) {
  const url = page && page.url;
  if (!url) return;
  const key = store.pageKey(url);
  if (decisionTimers.has(key)) return;      // a burst writes once, at its end
  const t = setTimeout(() => {
    decisionTimers.delete(key);
    try {
      const now = store.readPage(url);
      if (now) store.writeDecisionLog(now);
    } catch { /* the log is a convenience; it never fails a request */ }
  }, DECISION_DEBOUNCE_MS);
  if (typeof t.unref === 'function') t.unref();
  decisionTimers.set(key, t);
}

function sseOpen(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true);
}

// --- the bridge ---------------------------------------------------------
// A bot reply reaches the drawer only after it is on disk: the server owns
// persistence, chat.mjs only reports what the bots said. So a /page refetch
// after turn-end always agrees with what streamed.
//
// …and it is a POOL, not a child. Ordinary pages used to share one bridge and
// therefore one queue: a question on a blog post waited out a review round on a
// paper. pool.mjs dispatches them — one lane per page, several lanes at once,
// strictly serial inside a lane — and presents exactly the surface a single
// bridge presented, so everything below this line reads as it always did.
// `bridge_pool: 1` is the old behaviour, unchanged, on purpose.
const chat = NO_AGENTS ? null : createPool({
  onEvent: onChatEvent,
  max: store.readConfig().bridge_pool,
  idleMs: store.readConfig().bridge_idle_ms,
});

// --- the workspace bridges ------------------------------------------------
// A project-artifact page (workspace.mjs) is not filed under "Plugin pages":
// its chat belongs to the council project that produced the file, in that
// council's own state. So it gets its own bridge — same adapter, a different
// working root — created the first time such a page has something to say and
// kept for as long as the companion lives. One per council root, because a
// bridge's workspace is fixed when the child starts.
//
// One per (council root, PROJECT), since Phase 2. It was one per root while
// the bots could only read: the project inside a child moved with the page,
// because `/project open <id>` costs a turn and nothing else depended on it.
// Now something does — the child is spawned with exactly one writable
// directory (`projects/<id>/`), and an environment is fixed when a process
// starts. A second project in the same council therefore gets a second child
// with its own folder, rather than a `/project open` that would leave the
// first project's directory writable under the second project's page.
const workspaceChats = new Map();   // "<root>\0<project id>" → chat
const wsKey = (root, projectId) => `${root}\u0000${projectId}`;

// Which artifact a url is, cached for a moment. Every /thread, /reply,
// /interrupt and page load asks, and the answer costs half a dozen stat()s —
// worth memoizing, not worth remembering: a project deleted while the
// companion runs must stop being one within seconds, not at the next restart.
const ART_TTL = 4000;
const artCache = new Map();
function artifactOf(url) {
  const key = String(url || '');
  if (!key) return null;
  const now = Date.now();
  const hit = artCache.get(key);
  if (hit && now - hit.at < ART_TTL) return hit.art;
  const art = workspace.artifactState(key);
  if (artCache.size > 200) artCache.clear();
  artCache.set(key, { at: now, art });
  return art;
}
// a root the reader just answered for must be believed immediately
const forgetArtifacts = () => artCache.clear();

function workspaceChatFor(root, projectId, projectDir) {
  const key = wsKey(root, projectId);
  let c = workspaceChats.get(key);
  if (c) return c;
  c = createChat({
    onEvent: onChatEvent,
    root,
    // The one directory this child may write in. Absolute, and exactly this
    // project's folder: chat.mjs hands it to the CLIs as their write root, so
    // the enforcement is the CLIs' own and not a promise made in a prompt.
    writeRoot: projectDir || '',
    // …and the second writable folder, which belongs to the ROOT rather than to
    // this project: `<root>/sites/<name>/`, a site of the reader's own
    // (sites.mjs). Project lanes only — every other bridge passes nothing here
    // and keeps exactly the write scope it had.
    sitesRoot: sites.sitesRoot(root),
    // which project THIS page's chat is filed under. Still asked per turn —
    // the child is per project now, so the answer never changes, but a page
    // from ANOTHER project reaching this child would be a routing bug and the
    // null keeps it out of this project's chats rather than papering over it.
    projectOf: (u) => {
      const a = artifactOf(u);
      if (a && a.root === root && a.project_id === projectId) {
        return { id: a.project_id, title: a.project_title, path: a.path };
      }
      // …or a page that is merely FILED here, borrowing this lane for one
      // make-artifact turn (server.mjs POST /make-artifact). It is not an
      // artifact and gets no artifact banner — `path` is empty, and the
      // envelope reads `[web page: …]` as it does anywhere else — but it IS in
      // this project for the length of this turn, which is what decides the
      // chat it lands in and the folder it may write in. Anything filed
      // NOWHERE near this project still answers null: that would be a routing
      // bug, and the null keeps it out of this project's chats.
      const pg = store.readPage(u);
      if (pg && store.projectsOf(pg).some(p => p.root === root && p.id === projectId)) {
        return { id: projectId, title: workspace.projectTitle(root, projectId), path: '' };
      }
      return null;
    },
  });
  workspaceChats.set(key, c);
  return c;
}

// --- the blog bridges -------------------------------------------------------
// A page of the reader's own site, served locally by `jekyll serve`, whose
// SOURCE is a markdown file in a repo they have vouched for (blog.mjs). Same
// shape as a workspace bridge and for the same reason: the writable directory
// is baked into a child's environment when it spawns, so a scope means a
// child. One child per REPO — the repo is the write root, so it is also the
// lock, exactly as a project folder is (SPEC: "a lane = the child").
//
// Unlike a workspace bridge the working root stays the companion's own: a blog
// chat is an ordinary page chat filed under "Plugin pages". The reader's blog
// repo is somewhere the bots may EDIT; it is not somewhere this companion
// files conversations, and writing session records into a website's git repo
// would be a surprise nobody asked for.
//
// …and since 2026-11-06 one POOL of children per repo, not one child. The
// single child made every page of the reader's own blog wait on every other
// one: a question on one post queued behind a rewrite of another. Each post
// is its own lane (pool.mjs — one session, strictly serial), and different
// posts run at once, up to `bridge_pool` children per repo. Every child in
// the pool has the same one write root, the repo, so two turns may write in
// it at the same time. In practice they edit
// DIFFERENT files — each post's own markdown — and that is safe: nothing here
// holds a file open across a turn. What is shared is the turn-end census,
// which scans the whole repo; turns that overlap in one repo exclude each
// other's posts from what they report (noteOverlap below), so post A's turn
// never claims post B's rewrite. What two overlapping turns cannot be told
// apart on is a file NEITHER page owns — a brand-new draft, a picture under
// assets/ — which goes to whichever turn ends first (claimOnce).
const blogChats = new Map();        // repo root → pool

function blogChatFor(root, kind = 'jekyll') {
  let c = blogChats.get(root);
  if (c) return c;
  const direct = authoring.siteForRoot(AUTHORING_ROOT);
  const cfg = store.readConfig();
  const spawnBlogChild = ({ onEvent, denyBash }) => createChat({
    onEvent,
    // …and the commands this child may not run, which for every kind of blog
    // root is git and gh. The reader publishes their own website; Discuss has
    // no publish code and its bots are given no way to improvise one. See
    // blog.mjs — the rule belongs to the KIND and lives in code, so a config
    // restored onto another machine cannot arrive with it switched off.
    denyBash,
    // the ONE directory this child may write in. chat.mjs hands it to the CLIs
    // (BOTFERENCE_PLAN_EXTRA_WRITE_ROOTS), so the boundary is theirs to enforce
    // and not a promise made in a prompt. It is the REPO, because a directory
    // is the only thing an OS sandbox understands — that the bots touch one
    // post inside it is the envelope's instruction plus the turn-end census,
    // and blog.mjs says so out loud.
    writeRoot: root,
    // …and where the turn's PRODUCED files go, which is not where its records
    // go. The records stay in this companion's workspace (the paragraph above);
    // a figure, the script that drew it and its preview renders belong to the
    // book, so they go in the book's own scratch folder,
    // `<root>/.botference/plugin/artifacts/` (blog.mjs scratchDir — made here,
    // with `.botference/` gitignored in the reader's repo, scratch.mjs). It is
    // inside the write root already, so it widens nothing; what it changes is
    // the controller's idea of "the artifacts folder" — the one a summoned
    // build agent is told to save into, and the one the room's deliverables
    // note names — which would otherwise be `projects/plugin-pages/artifacts/`
    // in THIS repo. That is the report blog.mjs opens its scratch section
    // with: a redrawn figure landing in the Botference repo, and a copy script
    // handed to the reader.
    artifactsDir: scratch.ensureScratch(root),
    artifactsLink: blog.scratchLink(root),
    // …and the placement rule in short, for the one participant that never
    // sees a blog envelope: a summoned build agent (core/summon.py).
    summonNote: direct?.root === root ? authoring.builderPlacement(direct) : blog.summonPlacement(root, kind),
  });
  c = createPool({
    onEvent: onChatEvent,
    make: spawnBlogChild,
    denyBash: blog.deniedCommands(kind),
    max: cfg.bridge_pool,
    idleMs: cfg.bridge_idle_ms,
  });
  blogChats.set(root, c);
  return c;
}

// Which blog page a url is, cached for a moment exactly as artifactOf is: the
// answer costs a config read plus (on a first hit) a scan of the repo's front
// matter, and every /reply and page load asks.
const blogCache = new Map();
function blogOf(url) {
  const key = String(url || '');
  if (!key) return null;
  const now = Date.now();
  const hit = blogCache.get(key);
  if (hit && now - hit.at < ART_TTL) return hit.page;
  let page = blog.blogPageFor(key);
  const direct = authoring.siteForRoot(AUTHORING_ROOT);
  if (page?.confirmed && direct?.root === page.root) page = { ...page, suggest_mode: false, direct_edit: true };
  if (blogCache.size > 200) blogCache.clear();
  blogCache.set(key, { at: now, page });
  return page;
}
const forgetBlogPages = () => blogCache.clear();

function authoringFor(url) {
  const site = authoring.siteForRoot(AUTHORING_ROOT);
  if (!site || !url || artifactOf(url)) return null;
  let u;
  try { u = new URL(url); } catch { return null; }
  const pdf = store.kindOf(store.readPage(url) || {}) === 'pdf';
  if (!['http:', 'https:', 'file:'].includes(u.protocol) && !(u.protocol === 'bfp-pdf:' && pdf)) return null;
  const ownSite = blog.siteFor(url);
  if (ownSite && blog.realish(ownSite.root) !== site.root) return null;
  if (u.protocol === 'file:' && !pdf && !blog.sourceInRoot(site.root, blog.filePathOf(url), site.kind)?.rel) return null;
  return site;
}

// ---- the claim checker's sources -----------------------------------------
//
// checks.mjs is pure; this is the one place that knows where a page's words
// live. Two sources and no third:
//
//   the SNAPSHOT — what the reader is looking at, as the extension scraped it.
//     A PDF's is one <section> per page, so a "page 12" claim is checked
//     against page 12 and nothing else.
//   the FILE — for a `now reads` rewrite only, and only where this page IS a
//     file the bots may edit (a confirmed project artifact, or the markdown
//     behind a post on the reader's own site). Everywhere else there is no
//     file, the claim is not checkable, and no stamp is drawn. Read fresh on
//     every reply, deliberately: the whole question is what the file says NOW.
//
// Never throws: a check that cannot be made is a check that is not made.
const CHECK_FILE_MAX = 2 * 1024 * 1024;
function checkFileText(page) {
  let file = '';
  try {
    const art = artifactOf(page.url);
    if (art && art.confirmed && art.path) file = art.path;
    if (!file) {
      const bg = blogOf(page.url);
      if (bg && bg.confirmed && bg.source_path) file = bg.source_path;
    }
    if (!file) return '';
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > CHECK_FILE_MAX) return '';
    // blog.sourceText: a notebook is checked against its text projection,
    // never its JSON
    const src = blog.sourceText(file);
    // …and a markdown source in BOTH forms: a bot may quote the file
    // (`the [IEA](https://…) says`) or the words the page renders ("the IEA
    // says") — the same wording either way, and neither is "not in the file"
    if (!/\.(html?|svg)$/i.test(file)) {
      return `${checks.plainText(src)}\u0000${collateral.docBlocks(blog.mdDoc(src)).join(' ')}`;
    }
    return checks.plainText(src);
  } catch { return ''; }
}
function checksFor(page, text) {
  try {
    const html = store.readSnapshot(store.pageKey(page.url));
    return checks.checkReply(text, {
      pageText: html ? store.snapshotPdfText(html) : '',
      pageTextOf: html ? (n => store.snapshotPageText(html, n)) : null,
      fileText: checkFileText(page),
    });
  } catch { return []; }
}

// The bridge that owns a page's chat. Everything that submits a turn, asks
// what is queued or interrupts one goes through here — a project-artifact
// page must never reach the "Plugin pages" bridge, and an ordinary page must
// never reach a council's.
//
// ── THE LOCK TAXONOMY, IN ONE PLACE ───────────────────────────────────────
// This function IS the dispatcher's outer rule, and there are exactly two
// answers to it:
//
//   an ordinary page   → the pool (pool.mjs). Lane = the page. Turns on one
//                        page are serial; turns on different pages run at the
//                        same time, up to `bridge_pool`.
//   a project artifact → that project's own child. Lane = the PROJECT, because
//                        the lane and the child are the same thing here: one
//                        (root, project) → one process → one FIFO. That is the
//                        per-project WRITE LOCK, and it was already load-bearing
//                        before parallelism existed (Phase 2 bakes the writable
//                        directory into the child's environment at spawn).
//
// Everything that has to be attributed to a turn hangs off that second rule.
// The collateral census (`noteTurnStart` → `reportProjectChanges`) snapshots a
// PROJECT DIRECTORY and diffs it at turn-end; the send-review round ticker
// counts turn boundaries on ONE PAGE. Both are safe under parallelism for the
// same reason and by construction rather than by care: nothing that shares a
// project directory can run concurrently, because a project is one child, and
// nothing that shares a page can either, because a page is one lane.
//
// An UNCONFIRMED root falls back to no bridge at all: the reader has not yet
// said that directory is theirs, and spawning a child against it is precisely
// what the confirmation exists to gate.
//
// …and a THIRD answer since blog source pages: a page of the reader's own
// site, served locally out of a repo they have confirmed, whose source file
// this companion can name. Lane = the REPO, for the same reason a project's
// lane is the project: one repo, one child, one writable directory, one FIFO.
// A page under a registered origin that maps to NO source file is an ordinary
// web page on the ordinary pool — it can be discussed, and nothing is
// writable, which is the honest answer to "I do not know which file this is".
function chatFor(url) {
  if (!chat) return null;
  const writing = authoringFor(url);
  if (writing) return blogChatFor(writing.root, writing.kind);
  const art = artifactOf(url);
  if (art) {
    if (!art.confirmed) return null;
    return workspaceChatFor(art.root, art.project_id, art.project_dir);
  }
  const bg = blogOf(url);
  // …and a repo the reader has DECLINED is not a blog page at all any more:
  // "leave this page alone" is about the files, so the page goes back to being
  // the ordinary web page it looks like — discussable, with nothing writable —
  // rather than refusing every turn forever over a question already answered.
  if (bg && bg.source_path && bg.state !== 'no') {
    if (!bg.confirmed) return null;
    return blogChatFor(bg.root, bg.kind);
  }
  return chat;
}
const allChats = () => (chat ? [chat, ...workspaceChats.values(), ...blogChats.values()] : []);
// Does THIS page have a turn in flight or waiting anywhere? The mirror refill
// below asks before it rewrites a page chat: a turn owns that conversation
// until it ends, and refilling underneath one would race the reply about to
// land in it. Asked across every bridge, because a page's bridge can change
// (an unconfirmed root routes to none, a confirmed one to its own child).
const pageBusy = url => allChats().some(c => c.busyFor && c.busyFor(url));
const anyRunning = () => allChats().some(c => c.state() === 'running');
// The one word GET /health and GET /models both answer with, and they answered
// it with a copy each. "disabled" beats everything (--no-agents); after that,
// ANY bridge being up is "running", because the reader is asking whether the
// companion is working and it does not matter which child is.
const bridgeState = () =>
  (NO_AGENTS ? 'disabled' : (anyRunning() ? 'running' : chat.state()));
const totalQueue = () => allChats().reduce((n, c) => n + c.queueLength(), 0);
// Every turn the companion is holding, grouped by the page it is for — across
// the pool and every council child. `running` is the turn that has the floor;
// `queued` is what is behind it in that page's lane. See GET /health.
function queueRows() {
  const by = new Map();
  for (const c of allChats()) {
    for (const j of (c.jobs ? c.jobs() : [])) {
      if (j.control || !j.url) continue;
      const row = by.get(j.url) || { url: j.url, running: false, queued: 0 };
      if (j.running) row.running = true; else row.queued++;
      by.set(j.url, row);
    }
  }
  return [...by.values()];
}
// THE COMPANION'S OWN RECORD OF ONE PAGE'S TURNS, for GET /page: which of its
// chats (the page chat, a thread) has a bot turn running, and which have one
// waiting to start. The drawer's working chip and stop button follow this —
// not how long it has been since anything was heard — so a reload, a second
// tab or a lost turn-end all come back to the truth. Control turns carry no
// page, and the filing clerk's silent turns never spin, so neither is listed.
function turnsFor(u) {
  const key = store.pageKey(u);
  const out = [];
  for (const c of allChats()) {
    for (const j of (c.jobs ? c.jobs() : [])) {
      if (j.control || j.silent || !j.url || store.pageKey(j.url) !== key) continue;
      out.push({ target: j.target || store.PAGE_CHAT, state: j.running ? 'running' : 'waiting',
        ...(j.running ? { agents: j.agents || [] } : {}) });
    }
  }
  return out;
}
// a setting is process-wide inside a child, so it is imposed on every child
// that is awake; the asleep ones read the same config.json when they spawn
const controlAll = text => { for (const c of allChats()) c.control(text); };
// what the agents panel renders: the bridge's own model/effort/occupancy, plus
// the one setting the companion owns (verbosity). Assembled in one place so
// GET /models and every `models` broadcast agree field for field.
const EMPTY_MODELS = { current: null, options: null, status: null, effort: null, commands: null };
function modelsPayload() {
  const m = chat ? chat.models() : EMPTY_MODELS;
  return {
    current: m.current, options: m.options, status: m.status, effort: m.effort,
    // what can be typed in the drawer (the controller's command table), for
    // its /help popup and slash menu; null until the bridge has announced it
    commands: m.commands || null,
    verbosity: store.readConfig().verbosity,
    // who answers first on an @all turn (chat.mjs firstFor)
    first_reply: store.readConfig().first_reply,
    // which auth each agent will spawn with — status only, never the key
    keys: keys.status(),
  };
}

// A key or a mode only reaches the CLIs at the next bridge spawn, because an
// environment is fixed when a process starts. Rather than kill a turn to apply
// it, take the cheap opportunity: a bridge sitting idle is stopped here and
// respawns on the next mention, already carrying the new answer. A busy one is
// left alone and the caller is told the change waits.
function applyKeyChange() {
  if (NO_AGENTS || !chat) return { applies: 'now' };
  if (!anyRunning()) return { applies: 'now' };
  if (totalQueue() > 0) return { applies: 'next-restart' };
  for (const c of allChats()) c.stop();
  return { applies: 'now' };
}
// --- what the bots changed, and telling the tab -----------------------------
// Phase 2's other half. The bots may now rewrite the artifact the reader is
// looking at, and a browser has no idea a local file moved underneath it. So
// the companion takes a census of the project folder when a turn starts and
// another when it ends (workspace.scanProject), and the difference is
// broadcast as one `project-files` event.
//
// Turn-boundary, not a watcher: nothing runs while the reader is reading —
// no polling at rest, no fs.watch handles, and no event at all unless a turn
// happened AND something under the project actually moved. `sessions/` is not
// counted (botference writes the chat there during every turn, which would
// make every turn a change) — see workspace.scanProject.
//
// A reload cannot loop: reloading a tab starts no turn, and the event is only
// ever emitted from a turn-end.
//
// THE WATCH ON A PAGE, named. A page is in one of two modes:
//   idle      no census open for it
//   watching  a census (and, on an owned post, a file watch) is open, and it
//             belongs to ONE turn — the one whose turn-start opened it
// The mode lives in one record per page and moves only through setCensus,
// which refuses `watching → idle` unless the turn ending is the turn that
// started the watch. It used to be "is there a Map entry for this page", with
// no turn attached: a queued message dropped by "+ new chat" reported a
// turn-end of its own, consumed the running turn's entry and stopped its file
// watch, so whatever the bots wrote for the rest of that turn was never put
// back and never reported.
const CENSUS_MODES = Object.freeze(['idle', 'watching']);
const census = new Map();        // page url → {mode: 'watching', turnId, seen}
const IDLE_CENSUS = Object.freeze({ mode: 'idle', turnId: null, seen: null });
const censusOf = url => (url && census.get(url)) || IDLE_CENSUS;
// The open censuses, for noteOverlap: every page currently watching.
const watchingCensuses = () => [...census].filter(([, c]) => c.mode === 'watching');
// The one setter. `watching` opens (or replaces a stale) census for `turnId`;
// `idle` closes it and hands back what was being watched — or refuses, and
// hands back null, when the turn ending is not the one that started it.
function setCensus(url, next, turnId, seen = null) {
  if (!CENSUS_MODES.includes(next)) throw new Error(`census: unknown mode ${next}`);
  if (!url) return null;
  const id = turnId == null ? null : String(turnId);
  const cur = censusOf(url);
  if (next === 'watching') {
    census.set(url, { mode: 'watching', turnId: id, seen });
    return seen;
  }
  if (cur.mode !== 'watching') return null;
  if (cur.turnId !== id) {
    console.error(`[census] ${url}: turn ${id || '(none)'} ended, but the watch belongs to turn `
      + `${cur.turnId || '(none)'} — kept`);
    return null;
  }
  census.delete(url);
  return cur.seen;
}
// The last change set per page, for a tab that reconnected across it
// (GET /project-changes). Bounded, and the newest wins.
const lastChanges = new Map();   // page url → the event payload
const CHANGES_KEEP = 50;

// Remember this page's newest change set and tell every open tab. Three
// callers, and the three had a copy each — which matters more than the two
// lines it saves: the eviction is what keeps `lastChanges` from growing without
// bound, and a fourth caller that forgot it, or a copy that drifted on the
// bound, would leak quietly and forever.
// The other half of a change report: the edits nobody left a comment on. Both
// callers had this block written out, and both had to remember the same two
// things — save the page the threads were added to, and mark the payload so the
// tab knows to refetch before it reloads.
//
// `after` is a THUNK, and that is the point. Producing it is a whole-file read
// of up to collateral.SNAPSHOT_MAX (4 MB) plus a transform, and on a page in
// suggest mode the answer is thrown away — so it must not be computed until
// after the boolean that decides whether anyone will look at it. Passing the
// value would put the work back where it was.
// A page whose source the bots edit as MARKDOWN (a blog or book post, not an
// .html/.svg page that is its own source): the pages renderAnchors may repair.
function renderableSource(url) {
  try {
    const bg = blogOf(url);
    return !!(bg && bg.source_path && !/\.(html?|svg)$/i.test(bg.source_path));
  } catch { return false; }
}

function withCollateral(url, payload, seen, ev, after) {
  if (seen.noCollateral) return;
  const page = store.readPage(url);
  if (!page || !reportCollateral(page, seen, after(), ev)) return;
  store.savePage(page);
  payload.collateral = true;
  broadcast({ type: 'page', url });
}

function publishChanges(url, payload) {
  lastChanges.set(url, payload);
  if (lastChanges.size > CHANGES_KEEP) lastChanges.delete(lastChanges.keys().next().value);
  broadcast(payload);
}

// The artifact's own bytes, or '' — capped, and a read that fails is simply no
// snapshot, which costs the turn its collateral threads and nothing else.
function artifactSnapshot(art) {
  try {
    const st = fs.statSync(art.path);
    if (!st.isFile() || st.size > collateral.SNAPSHOT_MAX) return '';
    return fs.readFileSync(art.path, 'utf8');
  } catch { return ''; }
}

// ── turns that overlap in ONE writable folder ───────────────────────────
// A blog repo is served by a pool now (blogChatFor), so two posts' turns can
// run at once with the same write root, and each turn's census scans the
// whole repo. Without this, post A's turn-end would report post B's rewrite
// as its own: reload A's tab for it, open collateral threads for it, and — in
// direct authoring — rewrite B's front matter and file B as A's output.
//
// So every scan in a folder learns the SOURCE FILE of every other turn that
// ran in the same folder at any moment during it, and drops those files from
// what it reports. A file that is nobody's own source (a new draft, a picture)
// cannot be attributed by looking at the disk; it goes to the first turn that
// reports it and no later overlapping turn reports it again (claimOnce).
function noteOverlap(url, seen) {
  seen.t0 = Date.now();
  seen.others = new Set();
  for (const [u, { seen: other }] of watchingCensuses()) {
    if (u === url || !other || other.dir !== seen.dir) continue;
    if (other.source) seen.others.add(other.source);
    if (seen.source) (other.others ||= new Set()).add(seen.source);
  }
}
const claims = new Map();   // absolute file path → {url, at}
const CLAIMS_KEEP = 500;
// `changed` minus the files another turn in this folder owns or has already
// reported since this turn began. Recording what is left as this turn's.
function claimOnce(url, seen, changed) {
  const others = new Set([...(seen.others || [])]
    .filter(f => f && f !== seen.source)
    .map(f => path.relative(seen.dir, f).split(path.sep).join('/')));
  const mine = changed.filter(rel => {
    if (others.has(rel)) return false;
    const c = claims.get(path.join(seen.dir, rel));
    return !(c && c.url !== url && c.at >= (seen.t0 || 0));
  });
  const at = Date.now();
  for (const rel of mine) claims.set(path.join(seen.dir, rel), { url, at });
  while (claims.size > CLAIMS_KEEP) claims.delete(claims.keys().next().value);
  return mine;
}

function noteTurnStart(url, turnId) {
  // a turn-start with no turn-end for the last one: that watch is finished
  // (a page is one lane, so its turns never overlap — a census still open
  // here belongs to a turn whose end was lost)
  const stale = censusOf(url).seen;
  if (stale && stale.watch) { try { stale.watch.stop(); } catch { /* gone */ } }
  const writing = authoringFor(url);
  if (writing) {
    const bg = blogOf(url);
    const seen = { authoring: true, dir: writing.root, site: writing,
      source: bg?.source_path || '', noCollateral: !bg?.source_path,
      ...(bg?.source_path ? sourceShape(bg.source_path, bg.rel) : { text: '' }),
      before: authoring.scan(writing), at: new Date().toISOString() };
    // THE OWNERSHIP RULE (ownership.mjs): the post's markdown is the owner's
    // except its callouts. The raw text is kept and every version
    // the turn produces is watched, so turn-end can put back the bots' edits to
    // the owner's words without ever touching words the owner typed meanwhile.
    // Collateral threads are off for this file: a bot change to the owner's
    // text arrives as a card, a callout change stays without a trace, and what
    // is left in a diff is the owner's own typing, which is nobody's news.
    if (ownedSource(bg)) {
      const raw = rawSource(bg.source_path);
      if (raw != null) {
        seen.raw = raw;
        seen.watch = turnwatch.watchFile(bg.source_path);
        seen.noCollateral = true;
      }
    }
    noteOverlap(url, seen);
    setCensus(url, 'watching', turnId, seen);
    return;
  }
  const art = url ? artifactOf(url) : null;
  if (!art) return noteBlogTurnStart(url, turnId);
  if (!art.confirmed || !art.project_dir) return;
  setCensus(url, 'watching', turnId, {
    dir: art.project_dir,
    before: workspace.scanProject(art.project_dir),
    // …and the document itself, which is the half the census cannot give:
    // mtime and size say THAT the page moved, never what moved in it
    // (collateral.mjs)
    text: artifactSnapshot(art),
    at: new Date().toISOString(),
  });
}

// The same census, over a blog repo. Two differences, both of them about what
// a Jekyll repo IS:
//
//   · the scan skips `_site/` and the caches (blog.SKIP_DIRS). Those are the
//     RENDERED copy, and they all move a second after the bots save the
//     source — because jekyll rebuilt, which is the thing we are waiting for.
//     Counting them would make every turn "42 files changed" and the reload
//     would be reporting the build, not the edit.
//   · the document whose bytes are snapshotted for the collateral diff is the
//     MARKDOWN SOURCE, not the page the reader is looking at. The rendered
//     page is a photocopy; diffing it would attribute jekyll's own layout
//     churn to the bots.
function noteBlogTurnStart(url, turnId) {
  const bg = url ? blogOf(url) : null;
  if (!bg || !bg.confirmed || !bg.source_path) return;
  const seen = {
    blog: true,
    dir: bg.root,
    source: bg.source_path,
    kind: bg.kind,
    before: blog.scanSite(bg.root, bg.kind),
    // markdown, presented to the diff as one block per paragraph — see
    // blog.mdDoc: collateral.mjs finds its blocks in HTML tags, and raw
    // markdown has none, so an unblocked file diffs as one enormous region.
    //
    // …and NOT READ AT ALL in suggest mode, which is why the gate is here and
    // not only at reportCollateral. Every kind in blog.KIND_RULES is
    // `suggest:true` today, so this branch is the only branch — and it used to
    // read the whole source file (up to collateral.SNAPSHOT_MAX, 4 MB) and
    // transform it, once at turn start and again at turn end, on every blog
    // turn, so that reportCollateral could look at one boolean and throw both
    // away. `noCollateral` is decided first now and the work is skipped.
    ...(bg.suggest_mode ? { text: '' } : sourceShape(bg.source_path, bg.rel)),
    // …the instruction NOT to diff it. Collateral threads
    // exist to catch edits nobody commented on — a change that landed silently
    // because no thread stood where it landed. In suggest mode no change lands
    // during a turn at all: the bots propose, the file is untouched until the
    // reader accepts, and every proposal is already a card in front of them. A
    // diff here could therefore only report the reader's OWN accepted edits
    // back to them as if a bot had slipped them in, and the >6-region collapse
    // would fold a sweep the reader is mid-way through into one summary note.
    // The census itself stays: a picture placed under assets/ is still a real
    // write and the tab still has to reload for it.
    noCollateral: !!bg.suggest_mode,
    at: new Date().toISOString(),
  };
  // SUGGEST MODE MEANS THE FILE DOES NOT MOVE. The bots propose and the reader
  // accepts, so any change to the source during a turn that the companion did
  // not make itself (turnwatch's journal: an accepted card, a ✎ edit) is a
  // bot that wrote instead of proposing — or the reader typing in Obsidian,
  // which the watch tells apart. The turn-start text and the watch are what
  // turn-end needs to put such a write back (reportBlogChanges).
  if (bg.suggest_mode) {
    const raw = rawSource(bg.source_path);
    if (raw != null) {
      seen.raw = raw;
      seen.watch = turnwatch.watchFile(bg.source_path);
    }
  }
  noteOverlap(url, seen);
  setCensus(url, 'watching', turnId, seen);
}

// One source file's bytes, capped — the same read artifactSnapshot makes, and
// the same tolerance: a read that fails costs the turn its collateral threads
// and nothing else.
function sourceSnapshot(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > collateral.SNAPSHOT_MAX) return '';
    // a notebook's snapshot is its text projection (blog.sourceText), so the
    // diff sees cell text and never a JSON reformat
    return blog.sourceText(file);
  } catch { return ''; }
}

// The source as collateral reads it: its words a paragraph at a time
// (blog.sourceDoc), and the rendered words of its callouts, which are the
// bots' own and never open a thread (collateral.calloutOnly).
function sourceShape(file, name) {
  const raw = sourceSnapshot(file);
  return { text: blog.sourceDoc(raw, name), callouts: blog.calloutPlains(raw, name) };
}

// ---- who owns a post's words (ownership.mjs) -------------------------------
// A post of the owner's site in direct-edit mode, whose source is markdown the
// bots write in place. Notebooks and .html sources are not under the rule:
// their text is not the owner's prose in the same sense, and the rule was
// written for posts.
function ownedSource(bg) {
  return !!(bg && bg.direct_edit && bg.confirmed && bg.source_path && /\.(md|markdown)$/i.test(bg.source_path));
}
function rawSource(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile() || st.size > collateral.SNAPSHOT_MAX) return null;
    return fs.readFileSync(file, 'utf8');
  } catch { return null; }
}

// Quiet markers: the owner's own ✎ written straight into the post ('yours').
// No thread, no approval: content.js paints a faint dotted underline that says
// "your edit". They age out on their own. A bot's change to a callout gets NO
// marker (the owner's call, 2026-11-07), so only 'yours' is ever kept — a
// 'bots' record left from before is dropped the next time the list is written.
const MARKS_MAX = 40;
const MARK_DAYS = 7;
function addMarks(page, list) {
  const now = Date.now();
  const keep = (page.marks || []).filter(m => m && m.kind === 'yours' && now - (Date.parse(m.at || '') || 0) < MARK_DAYS * 864e5);
  for (const m of list) {
    const quote = String(m.quote || '').replace(/\s+/g, ' ').trim().slice(0, 600);
    if (!quote || m.kind !== 'yours') continue;
    keep.push({ id: `mk${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`, kind: 'yours',
      quote, ...(m.prefix ? { prefix: String(m.prefix).slice(-32) } : {}),
      ...(m.suffix ? { suffix: String(m.suffix).slice(0, 32) } : {}),
      ...(m.by ? { by: String(m.by).slice(0, 40) } : {}), at: new Date(now).toISOString() });
  }
  page.marks = keep.slice(-MARKS_MAX);
}

// Cards are stored whole (store.sanitizeCard keeps 8,000 characters of each
// side), so a held change longer than that cannot be a card that applies. It
// is still put back; its card says so and names where the bots' version of
// the whole post was saved, so nothing is lost.
const CARD_SIDE_MAX = 7900;

// Turn-end for a post under the ownership rule. `steps` are the versions the
// watch saw. Puts the bots' edits to the owner's words back (compare-and-swap:
// a file that moved again since it was read is re-planned with that version
// as one more step) and posts the cards to the conversation that asked. A
// callout the bots changed is simply left as they wrote it: no marker.
function settleOwnership(url, seen, steps, ev, { proposeOnly = false } = {}) {
  const file = seen.source;
  let disk = rawSource(file);
  if (disk == null || seen.raw == null) return null;
  const list = steps.slice();
  if (!list.length || list[list.length - 1].text !== disk) list.push({ text: disk, by: turnwatch.classify(file) });
  let p = ownership.plan(seen.raw, list);
  if (p.changed) {
    for (let tries = 0; tries < 3; tries++) {
      const now = rawSource(file);
      if (now === p.final) {
        turnwatch.noteUserWrite(file, p.result);
        fs.writeFileSync(file, p.result);
        break;
      }
      if (now == null) return null;
      list.push({ text: now, by: turnwatch.classify(file) });
      p = ownership.plan(seen.raw, list);
      if (!p.changed) break;
    }
  }
  if (!p.cards.length) return p;
  const agents = (ev && Array.isArray(ev.agents) && ev.agents.length) ? ev.agents : [];
  const who = agents.length === 1 ? `@${agents[0]}` : 'the bots';
  const page = store.readPage(url);
  if (!page) return p;
  let saved = '';
  const cards = p.cards.map(c => {
    const base = { id: suggest.newId(), current: c.current, proposed: c.proposed,
      ...(c.deletes ? { deletes: true } : {}),
      why: proposeOnly
        ? `${who} wrote this into the file instead of proposing it; it was put back for you to decide`
        : `${who} wrote this into your text directly; it was put back for you to decide` };
    if (c.current.length <= CARD_SIDE_MAX && c.proposed.length <= CARD_SIDE_MAX) return { ...base, state: 'open' };
    if (!saved) {
      try {
        const dir = path.join(scratch.ensureScratch(seen.dir), 'bot-versions');
        fs.mkdirSync(dir, { recursive: true });
        saved = path.join(dir, `${path.basename(file, path.extname(file))}.${Date.now().toString(36)}.md`);
        fs.writeFileSync(saved, p.final);
      } catch { saved = ''; }
    }
    return { ...base, current: c.current.slice(0, CARD_SIDE_MAX), proposed: c.proposed.slice(0, CARD_SIDE_MAX),
      state: 'needs-manual', reason: 'too-long',
      detail: `too long to offer as one card${saved ? ` — the bots' whole version of the post is in ${path.relative(seen.dir, saved)}` : ''}` };
  });
  const target = (ev && typeof ev.target === 'string' && store.msgsOf(page, ev.target)) ? ev.target : store.PAGE_CHAT;
  const n = cards.length;
  const msg = store.appendMsg(page, target, { author: 'botference',
    text: proposeOnly
      ? `${who} edited the source directly instead of proposing. ${n === 1 ? 'That change was' : `Those ${n} changes were`} `
        + 'put back in the file, and ' + (n === 1 ? 'is' : 'are') + ' below as suggestions: Accept makes the change, Reject leaves the text as it is.'
      : `${who} edited your words in the post directly. ${n === 1 ? 'That change was' : `Those ${n} changes were`} `
        + 'put back in the file, and ' + (n === 1 ? 'is' : 'are') + ' below as suggestions: Accept makes the change, Reject leaves your text as it is. '
        + '(Callouts, figures and new files are the bots’ to edit; everything else in the post is yours.)',
    suggestions: cards });
  if (msg) broadcast({ type: 'chat', kind: 'reply', url: page.url, target, msg });
  store.savePage(page);
  broadcast({ type: 'page', url: page.url });
  return p;
}

// Turn-end for a SUGGEST-MODE source that moved during the turn. Markdown
// gets exactly the put-back the ownership rule gives a direct-edit post
// (settleOwnership: the bots' hunks back out, each one a card to Accept or
// Reject, the reader's own typing kept). Anything else (a notebook's JSON, an
// .html source) has no card machinery that would make sense of its diff, so
// it is reported and left: the thread says the file changed and where.
function settleSuggestSource(url, seen, steps, ev) {
  const disk = rawSource(seen.source);
  if (disk == null || disk === seen.raw) return;
  // every version the watch saw was the reader's (the journal, or Obsidian
  // with this file open): nothing of the bots' to put back
  const last = [...steps, { text: disk, by: steps.length && steps[steps.length - 1].text === disk
    ? steps[steps.length - 1].by : turnwatch.classify(seen.source) }];
  if (last.every(st => st.by === 'user')) return;
  if (/\.(md|markdown)$/i.test(seen.source)) {
    settleOwnership(url, seen, steps, ev, { proposeOnly: true });
    return;
  }
  const agents = (ev && Array.isArray(ev.agents) && ev.agents.length) ? ev.agents : [];
  const who = agents.length === 1 ? `@${agents[0]}` : 'the bots';
  const rel = path.relative(seen.dir, seen.source).split(path.sep).join('/');
  draftReceipt(url, (ev && typeof ev.target === 'string') ? ev.target : store.PAGE_CHAT,
    `${who} changed \`${rel}\` directly instead of proposing the change. It was left as they wrote it — `
    + 'this kind of file cannot be offered back as suggestions, so check it before you rebuild or publish.');
}

// ---- the edits nobody commented on ---------------------------------------
// The backstop. A bot asked to fix one passage often has to follow the change
// out into the rest of the draft — a cross-reference, a paragraph that now
// contradicts itself — and that is wanted. What is not wanted is it landing
// SILENTLY: there is no thread at that spot, so nothing narrates it, and the
// reloaded tab shows the new sentence looking exactly like prose nobody
// touched.
//
// So the turn's before/after text is diffed (collateral.regionsFrom) and every
// changed region no thread already covers becomes a thread of its own, written
// with the same three fields the track-changes machinery already runs on:
// `quote` = what stands there now, `prior_quote` = what it replaced,
// `addressed` = the amber "ready for review" state. The extension needs no
// change at all — content.js paints from those three and asks no questions
// about who wrote them.
//
// `auto: true` is the only new field, and it exists for the dedupe to read: it
// is what tells a later turn "this thread is the machine's, not the reader's",
// which is the difference between suppressing a second change to the same
// passage and reporting it. Nothing renders differently on it.
//
// Send review is already right about these and needs no rule: an auto-thread is
// `addressed`, and `workspace.openThreads` excludes addressed threads because a
// bot has had its go and it is the reader's turn to look — which is exactly
// what this is.
// `after` is the document's bytes as the turn ended — the artifact's own HTML,
// or (on a blog page) the MARKDOWN SOURCE the page was rendered from. The diff
// basis is deliberately the file the bots edited rather than the page the
// reader is looking at: the rendered copy is regenerated wholesale by jekyll
// and diffing it would attribute the build to the bots.
function reportCollateral(page, seen, afterIn, ev) {
  if (!page || !seen || !seen.text) return 0;
  // a page's own bytes arrive as a string; a markdown source as sourceShape's
  // {text, callouts}
  const shape = afterIn && typeof afterIn === 'object' ? afterIn : { text: afterIn || '', callouts: [] };
  const after = shape.text;
  if (!after) return 0;
  // …and never on a turn that proposed instead of writing (noteBlogTurnStart
  // says why at length). Suggestions are cards by construction; they are not
  // regions discovered in a diff, and they must not be summary-collapsed.
  // Kept as a BACKSTOP: both callers now check the same boolean before they
  // build the `after` argument, because building it is a whole-file read.
  if (seen.noCollateral) return 0;
  const agents = (ev && Array.isArray(ev.agents) && ev.agents.length) ? ev.agents : [];
  const who = agents.length === 1 ? `@${agents[0]}` : 'the bots';
  const author = store.isAgentAuthor(agents[0]) ? agents[0] : 'claude';
  let made = 0;
  try {
    // the conversation the turn answered: a change made for it is told as such,
    // and one that landed inside its own passage is adopted by it
    const origin = (ev && typeof ev.target === 'string') ? ev.target : '';
    const callouts = (seen.callouts || []).length || (shape.callouts || []).length
      ? { before: seen.callouts || [], after: shape.callouts || [] } : null;
    const plan = collateral.collateral(seen.text, after, page, { since: seen.at, who, origin, callouts });
    // …and FIRST, the repairs. A region whose old text was a reader's own
    // quoted passage does not become a new thread announcing the change — it
    // goes back into the thread that was about to orphan, which is where the
    // reader is already looking. `collateral()` has already made sure a region
    // cannot do both, so this loop and the next never cover the same change.
    for (const h of plan.heals) {
      const thread = (page.threads || []).find(t => t && t.id === h.thread_id);
      if (!thread) continue;
      const done = store.healThread(thread, {
        quote: h.quote, prefix: h.prefix, suffix: h.suffix, deleted: h.deleted, inserted: h.inserted,
      });
      if (!done.ok || !done.changed) continue;
      // who changed it, for the page's green underline ("changed by Codex")
      if (agents.length) thread.changed_by = agents.slice();
      // the narration the bot never wrote, in the reader's own thread — and it
      // is what flips the thread amber (appendMsg sets `addressed` for an
      // agent author), so it sorts into "ready for review" like any answer
      store.appendMsg(page, thread.id, { author, text: h.text });
      made++;
    }
    for (const t of plan.threads) {
      const thread = store.addThread(page, {
        quote: t.quote, prefix: t.prefix, suffix: t.suffix, text: t.text, author,
      });
      thread.auto = true;
      // who changed it, for the page's green underline ("added by Claude")
      if (agents.length) thread.changed_by = agents.slice();
      if (t.summary) thread.auto_summary = true;
      if (t.prior_quote) thread.prior_quote = t.prior_quote;
      // new words where there were none: painted as an arrival, nothing struck
      else if (t.kind === 'insert') thread.inserted = true;
      // …and the conversation it came out of, which the drawer links both ways
      if (t.origin_thread) thread.origin_thread = t.origin_thread;
      if (t.origin) thread.origin = t.origin;
      // the amber middle state, straight away: a bot has been here and it is the
      // reader's turn to look, which is what this thread IS
      store.setThreadStatus(thread, 'ready', author);
      made++;
    }
  } catch { return 0; }   // a diff that throws must never cost the turn its reload
  return made;
}



// The turn built a site — now the publish button can point at it.
//
// Same shape as the census above and for the same reason: nothing runs while
// the reader is reading, and nothing runs unless a turn actually happened on a
// project artifact page in a confirmed root. A site counts once it is a git
// repo with an `origin` remote AND a host that can serve it (a Netlify site id
// in `.netlify/state.json`, or GitHub Pages by CNAME / docs / gh-pages), which
// is exactly the moment there is an address worth putting on a button.
//
// An existing target of that name is never overwritten — see
// sites.registerSiteTargets. The `page` event is what makes the drawer refetch
// and offer the new target without a reload.
function registerNewSites(ev) {
  const url = ev && ev.url;
  const art = url ? artifactOf(url) : null;
  if (!art || !art.confirmed || !art.root) return;
  let added = [];
  try { added = sites.registerSiteTargets(art.root); } catch { return; }
  if (added.length) broadcast({ type: 'page', url });
}

function reportProjectChanges(ev) {
  const url = ev && ev.url;
  // only the turn that opened the watch may close it (setCensus)
  const seen = setCensus(url, 'idle', ev && ev.turn_id);
  if (!seen) return;
  if (seen.authoring) { void reportAuthoringChanges(url, seen, ev); return; }
  if (seen.blog) return reportBlogChanges(url, seen, ev);
  const art = artifactOf(url);
  // the project was deleted, or the root un-confirmed, while the turn ran
  if (!art || !art.confirmed || art.project_dir !== seen.dir) return;
  const changed = workspace.diffScans(seen.before, workspace.scanProject(seen.dir));
  if (!changed.length) return;
  // the artifact's own path inside its project — the difference between
  // "reload, you are looking at the old one" and "they changed something else"
  const own = path.relative(seen.dir, art.path).split(path.sep).join('/');
  const payload = {
    type: 'project-files',
    url,
    root: art.root,
    project_id: art.project_id,
    project_title: art.project_title,
    count: changed.length,
    // whether THIS page is one of them
    page_changed: changed.includes(own),
    files: changed.slice(0, workspace.CHANGED_LIST_MAX),
    at: new Date().toISOString(),
  };
  // …and, where the page ITSELF moved, what moved in it that nobody had left a
  // comment on. Before the reload event, so the tab that comes back is already
  // carrying the threads (the record is saved here; `project-files` makes the
  // tab refetch it).
  if (payload.page_changed) withCollateral(url, payload, seen, ev, () => artifactSnapshot(art));
  publishChanges(url, payload);
}

async function reportAuthoringChanges(url, seen, ev) {
  const site = authoringFor(url);
  // the watch ends with the turn, whatever else happens
  const steps = seen.watch ? seen.watch.stop() : null;
  if (!site || site.root !== seen.dir) return;
  const changed = claimOnce(url, seen, workspace.diffScans(seen.before, authoring.scan(site)));
  if (!changed.length) return;
  // the owner's words first: put back what a bot wrote into them, before any
  // other part of turn-end reads the file
  const ownRel = seen.source ? path.relative(site.root, seen.source).split(path.sep).join('/') : '';
  if (steps && ownRel && changed.includes(ownRel)) {
    try { settleOwnership(url, seen, steps, ev); }
    catch (e) { console.error('[ownership]', e.message); }
  }
  // …and the OTHER posts. The put-back above is one file's machinery (the
  // turn-start text it diffs against is only ever this post's), so a bot that
  // wrote into a different existing post's prose is not put back — but it is
  // never silent either: the conversation that asked is told which posts
  // moved, and that they were left as the bots wrote them. Only on a page
  // that has its own post: from a reading conversation, editing existing
  // drafts is the job it was given.
  if (ownRel) {
    const others = changed.filter(rel => rel !== ownRel && /\.(md|markdown)$/i.test(rel)
      && seen.before.has(rel) && !rel.startsWith('.botference/'));
    if (others.length) {
      const agents = (ev && Array.isArray(ev.agents) && ev.agents.length) ? ev.agents : [];
      const who = agents.length === 1 ? `@${agents[0]}` : 'the bots';
      const list = others.slice(0, 12).map(r => `\`${r}\``).join(', ') + (others.length > 12 ? `, and ${others.length - 12} more` : '');
      try {
        draftReceipt(url, (ev && typeof ev.target === 'string') ? ev.target : store.PAGE_CHAT,
          `${who} also changed ${others.length === 1 ? 'another existing post' : `${others.length} other existing posts`}: ${list}. `
          + `Only this post's own words are put back automatically, so ${others.length === 1 ? 'that change was' : 'those changes were'} `
          + 'left as the bots wrote them — look them over before you publish.');
      } catch (e) { console.error('[ownership] other posts:', e.message); }
    }
  }
  try {
    const posts = authoring.changedPosts(site, changed, seen.before, url, store.readConfig(),
      { keepFront: seen.raw != null && seen.source ? [seen.source] : [] });
    forgetBlogPages();
    const bg = blogOf(url);
    const source = bg?.source_path ? path.relative(site.root, bg.source_path) : '';
    const assetsChanged = changed.some(p => /^(assets|images|img|media|_sass|_layouts|_includes)\//.test(p) || p === '_config.yml');
    const payload = { type: 'blog-files', url, root: site.root, serve_origin: site.serve_origin,
      source, page_changed: !!source && (changed.includes(source) || assetsChanged), assets_changed: assetsChanged,
      count: changed.length, files: changed.slice(0, workspace.CHANGED_LIST_MAX), at: new Date().toISOString() };
    if (source && changed.includes(source)) withCollateral(url, payload, seen, ev,
      () => sourceShape(bg.source_path, bg.rel));
    // Source articles must not reload merely because the local site changed.
    publishChanges(url, payload);
    for (const post of posts) {
      let page;
      // a post's record that is on disk but unreadable is left alone (upsertPage
      // refuses); the rest of the turn's posts still go through
      try {
        page = store.upsertPage({ url: post.url, title: post.title,
          ...(store.normUrl(post.url) !== store.normUrl(url) ? { source_url: url } : {}) });
      } catch (e) { console.error(`plugin: ${e.message}`); continue; }
      if (page.url !== store.normUrl(url)) {
        const original = store.readPage(url);
        page.draft_context ||= `Source: ${original?.title || url} · ${url}\n`
          + priorMsgs(original || {}, ev.target).map(m => `${m.author}: ${m.text}`).join('\n').slice(-24000);
        store.savePage(page);
      }
      try {
        const original = store.readPage(url);
        if (original) projectNetwork.observeOutput(original, site, post, { create: !seen.before.has(post.rel) });
      } catch (e) { console.error('[project-network] output indexing:', e.message); }
      try {
        await draftPreview.start(post);
        publishChanges(page.url, { ...payload, url: page.url, source: post.rel, page_changed: true });
        if (page.url !== store.normUrl(url)) draftReceipt(url, ev.target,
          `Updated \`${post.rel}\` in your site. [Open the local preview](<${post.url}>).`);
      } catch (e) { draftReceipt(url, ev.target, `Saved \`${post.rel}\` in your site. Preview: ${post.url}\n${e.message}`); }
    }
  } catch (e) {
    draftReceipt(url, ev.target, `Site files changed, but the companion could not finish checking them: ${e.message}`);
  }
}

// The same report for a blog page, and the loop it closes.
//
// The reader commented on a rendered page; the bots edited the markdown behind
// it; jekyll noticed the save and rebuilt (that is what `jekyll serve` does,
// with or without --livereload). What is left is telling the TAB, because a
// browser has no idea a file three directories away has changed: `blog-files`
// with `page_changed` true means "the post you are reading was rewritten —
// reload", and the reader sees the regenerated page.
//
// A repo with --livereload gets there twice, harmlessly: livereload's own
// socket reloads the tab, this event reloads it again if it beat the rebuild,
// and neither can loop because a reload starts no turn.
//
// The BUILD IS NOT WAITED FOR, deliberately. A companion that polled for
// `_site/` to settle would be guessing at somebody else's watcher; the tab is
// told as soon as the source moved, and a reload that lands a moment early
// shows the previous render for one keystroke of time and is reloaded again by
// livereload where it is on. The alternative — hold the reader's page back
// while we watch a directory — is worse and less honest.
function reportBlogChanges(url, seen, ev) {
  // the watch ends with the turn, whatever else happens
  const steps = seen.watch ? seen.watch.stop() : null;
  const bg = blogOf(url);
  if (!bg || !bg.confirmed || bg.root !== seen.dir) return;   // un-confirmed mid-turn
  // THE SAFETY NET, before the census, so what it places is counted like any
  // other file that moved: a picture a card of this turn proposes, missing
  // from the book, present by name in the scratch folder, is copied into place
  // — never over an existing file (scratch.mjs says why at length).
  let placed = [];
  try { placed = scratch.placeFromScratch(bg, seen.cards || []); } catch { placed = []; }
  if (placed.length) console.log(`[blog] ${scratch.placedNote(placed)} (${bg.root})`);
  const changed = claimOnce(url, seen, workspace.diffScans(seen.before, blog.scanSite(seen.dir, seen.kind || bg.kind)));
  if (!changed.length) return;
  const own = path.relative(seen.dir, seen.source).split(path.sep).join('/');
  // a suggest-mode source the bots wrote into directly (noteBlogTurnStart)
  if (steps && seen.raw != null && changed.includes(own)) {
    try { settleSuggestSource(url, seen, steps, ev); }
    catch (e) { console.error('[suggest-mode]', e.message); }
  }
  const payload = {
    type: 'blog-files',
    url,
    root: bg.root,
    serve_origin: bg.serve_origin,
    source: own,
    count: changed.length,
    // whether the post the reader is reading is one of them
    page_changed: changed.includes(own),
    // …and whether anything under assets/ moved, which is the other half of
    // "the page looks different now": a picture was placed or replaced
    assets_changed: changed.some(rel => (bg.assets || []).some(a => rel.startsWith(`${a}/`))
      || (bg.images || []).includes(rel)),
    files: changed.slice(0, workspace.CHANGED_LIST_MAX),
    // …and what the companion placed itself, said in the census in the
    // reader's words, so a picture that appeared in the book is never a
    // mystery: "placed images/x.png from scratch"
    ...(placed.length ? { placed, placed_note: scratch.placedNote(placed) } : {}),
    at: new Date().toISOString(),
  };
  // an image placed in the post is a change to the page as surely as a
  // rewritten paragraph is, and the reader wants to look at it
  if (payload.assets_changed) payload.page_changed = true;
  // a book whose builder does not rebuild itself: the reload waits for the
  // owner's rebuild command instead of landing on the old build
  holdForRebuild(url, bg, payload);
  if (changed.includes(own)) {
    // …and the edits nobody commented on, diffed on the SOURCE — in the words
    // the page renders (blog.mdDoc takes every paragraph through anchor.js's
    // plainOf first), so the threads it opens anchor on the page instead of
    // being born orphaned on a link's brackets.
    withCollateral(url, payload, seen, ev,
      () => sourceShape(seen.source, seen.source));
  }
  publishChanges(url, payload);
}

// --- the mirror, kept level with the council ------------------------------
// A project artifact page standing in a council session shows a MIRROR of that
// session: `page_chat` is the tail `sessionTail` read off disk when the chat
// was opened, plus whatever the drawer has appended since. The same session is
// also open in the TUI and in the council's own web UI — a different bridge,
// the same file — and turns made THERE never touch this companion. Without
// what follows, the reader chats in the council, comes back to the artifact
// tab, and sees a conversation that stopped hours ago.
//
// The whole of the freshness test is one number: `page.session_sync`, the
// session file's mtime as of the last refill. Disagreement means the council
// has written since, and the answer is to read the tail again.
//
// ── THE HONESTY RULE ───────────────────────────────────────────────────────
// After a refill the session file is the truth. A message the drawer authored
// becomes a `restored:true` entry like every other, offered no edit and no
// delete — because that is now what it is: a line in somebody else's record.
// The one exception is a message the file CANNOT have seen yet: anything this
// companion stamped after the file's own mtime (a note typed while the agents
// were off, a guest's comment that summoned nobody). Deleting those would be
// losing words no other copy holds, so they are kept under the refilled tail.
const MIRROR_KEEP = 20;

function refillMirror(page, art) {
  if (!page || !page.session_id || !art || !art.confirmed) return false;
  const mtime = workspace.sessionMtime(art.root, art.project_id, page.session_id);
  if (!mtime || Number(page.session_sync) === mtime) return false;
  // a turn owns this conversation until it ends — try again on the next quiet read
  if (pageBusy(page.url)) return false;
  const session = workspace.sessionTail(art.root, art.project_id, page.session_id);
  // a half-written file parses as nothing; saying "no change" is the harmless
  // direction to fail in, and the next event or read will find it whole
  if (!session) return false;
  // A tie counts as unseen: a message stamped in the same millisecond as the
  // file's mtime arrived after that write (a turn's own saves are refused
  // above while it is busy), and keeping a line twice is the harmless way to
  // be wrong; dropping the reader's words is not.
  const unseen = (page.page_chat || [])
    .filter(m => m && !m.restored && Date.parse(m.ts) >= mtime)
    .slice(-MIRROR_KEEP);
  page.page_chat = unseen.length ? [...session.msgs, ...unseen] : session.msgs;
  page.session_total = session.total;
  page.session_title = session.title;
  page.session_sync = mtime;
  store.savePage(page);
  return true;
}

// The page's chat has just been moved out from under its lane. The SESSION
// half of that needs nothing — `session_id` on the record is the whole of the
// resume decision and it is read when a turn reaches the front of the queue
// (chat.mjs planSteps), so the next turn on a page with none plans `/new` by
// itself. What does need saying is the QUEUE: turns already waiting were
// written into the chat that is no longer here, and letting them land in the
// fresh one is precisely the thing the reader pressed the button to stop.
function forgetLiveChat(url) {
  const owner = chatFor(url);
  return (owner && owner.dropQueued) ? owner.dropQueued(url) : 0;
}

// The read path. Every drawer asks GET /page on load and after every `page`
// broadcast, so this is where a tab returning to a stale mirror catches up —
// no watcher required and nothing running while nobody is looking.
function freshenMirror(page) {
  if (!page || !page.session_id) return page;
  const art = artifactOf(page.url);
  if (!art || !art.confirmed) return page;
  noteStanding(page.url, art, page.session_id);
  refillMirror(page, art);
  return page;
}

// --- watching, but only while somebody is looking --------------------------
// The read path alone leaves an OPEN drawer stale until something else makes
// it refetch. So a session a connected tab is standing in is watched.
//
// ── WHY fs.watch AND NOT A HEARTBEAT STAT ──────────────────────────────────
// The SSE heartbeat is 15s, and "your council reply appears within fifteen
// seconds" is not a live mirror — the reader flips tabs in one. fs.watch is
// event-driven, costs one handle per sessions DIRECTORY (not per session), and
// still does zero work at rest. The DIRECTORY is watched rather than the file
// because botference saves a session by writing a temp file and renaming it
// over the old one: a watch on the file itself follows the replaced inode and
// goes deaf after the first save. Events are filtered to the one basename,
// debounced, and answered with a stat — a spurious event costs one syscall.
//
// ── NOTHING RUNS AT REST ───────────────────────────────────────────────────
// Watchers exist only while (a) at least one client is connected and (b) at
// least one page a client has recently read is standing in a council session.
// The last tab closing closes them; `persistent:false` means one can never
// hold the process open.
//
// ── AND NEVER FROM OUR OWN WRITES ──────────────────────────────────────────
// The bridge this companion spawns is botference, and it saves the same file
// on every turn. `refillMirror` refuses while a turn for that page is in
// flight or queued (`pageBusy`), so a turn's own saves never rewrite the chat
// it is answering into; the save that lands after turn-end is picked up on the
// next event or read, when it is simply the truth like any other.
const SESSION_DEBOUNCE_MS = 300;
// How long a page stays "a tab is standing here" after its record was last
// read. Every drawer re-reads on load and on every `page` broadcast, so this
// is generous; a tab idle past it goes stale until its next read, which
// refills. Bounded so a long session cannot accumulate watchers.
const STANDING_TTL_MS = 10 * 60 * 1000;
const STANDING_MAX = 40;
const standing = new Map();          // page url → {file, at}
const sessionWatchers = new Map();   // sessions dir → fs.FSWatcher
let touchTimer = null;
const touched = new Set();

function noteStanding(url, art, sid) {
  const file = workspace.sessionFile(art.root, art.project_id, sid);
  if (!file) return;
  standing.delete(url);
  standing.set(url, { file, at: Date.now() });
  while (standing.size > STANDING_MAX) standing.delete(standing.keys().next().value);
  syncWatchers();
}

const anyClients = () => sseClients.size > 0 || wsClients.size > 0;

function wantedDirs() {
  const dirs = new Set();
  const now = Date.now();
  for (const [url, s] of [...standing]) {
    if (now - s.at > STANDING_TTL_MS) { standing.delete(url); continue; }
    dirs.add(path.dirname(s.file));
  }
  return dirs;
}

function syncWatchers() {
  const wanted = anyClients() ? wantedDirs() : new Set();
  for (const [dir, w] of [...sessionWatchers]) {
    if (wanted.has(dir)) continue;
    try { w.close(); } catch { /* already gone */ }
    sessionWatchers.delete(dir);
  }
  for (const dir of wanted) {
    if (sessionWatchers.has(dir)) continue;
    let w = null;
    try {
      w = fs.watch(dir, { persistent: false }, (_ev, name) => onSessionTouch(dir, name));
    } catch { continue; }   // an unreadable directory simply is not watched
    w.on('error', () => { try { w.close(); } catch { } sessionWatchers.delete(dir); });
    sessionWatchers.set(dir, w);
  }
}

function onSessionTouch(dir, name) {
  // no filename (some platforms) means "something in here" — take the whole
  // directory as touched and let the mtime comparison decide
  touched.add(name ? path.join(dir, String(name)) : dir);
  if (touchTimer) return;
  touchTimer = setTimeout(() => {
    touchTimer = null;
    const hits = new Set(touched);
    touched.clear();
    for (const [url, s] of [...standing]) {
      if (!hits.has(s.file) && !hits.has(path.dirname(s.file))) continue;
      const page = store.readPage(url);
      if (!page || !page.session_id) { standing.delete(url); continue; }
      const art = artifactOf(url);
      if (!art || !art.confirmed) continue;
      // `page` is the existing re-render signal: every drawer refetches the
      // record and draws the new tail, keeping its drafts and its scroll
      if (refillMirror(page, art)) broadcast({ type: 'page', url: page.url });
    }
    syncWatchers();
  }, SESSION_DEBOUNCE_MS);
  if (typeof touchTimer.unref === 'function') touchTimer.unref();
}

// ---- the review round, as one visible thing ------------------------------
//
// A round fans out into one turn per open comment (see /send-review). Each of
// those turns spins its own card, and the cards are scattered down a rail the
// reader has to scroll. So the round — the thing the reader actually started —
// had no representation anywhere: no count, no position in it, no end. Twenty
// comments in, "is this still going?" was a question the UI could not answer.
//
// So the companion keeps the round, because the companion is what HAS it: it
// built the queue, it names the threads, and it sees every turn boundary. The
// tab renders a broadcast, and holds no round state of its own — which is what
// makes the strip survive a refresh, a reopened drawer, and a second tab.
//
// The state is deliberately thin: which threads are still to come, which one is
// in flight, how many are answered. Everything else the strip shows (the quote,
// the link) is a lookup into the record the tab already has.
const rounds = new Map();          // page url → round
// A finished round's "round done — N answered" note is kept this long so a tab
// that was closed for the last turn still comes back to the outcome rather than
// to silence. Past that it is history, and the thread cards are the record.
const ROUND_KEEP_MS = 5 * 60 * 1000;

function roundPayload(url, r) {
  return {
    type: 'round', url,
    running: !r.done_at,
    total: r.total,
    answered: r.answered,
    // the thread a bot is answering RIGHT NOW, or null between turns
    current: r.current,
    // …and its words, so the strip can name it without a record lookup that
    // may not have arrived yet
    current_quote: r.current ? (r.quotes[r.current] || '') : '',
    started_at: r.started_at,
    done_at: r.done_at || null,
  };
}

function broadcastRound(url) {
  const r = rounds.get(url);
  if (r) broadcast(roundPayload(url, r));
}

function startRound(url, page, threadIds, { wrap = false } = {}) {
  const quotes = {};
  for (const id of threadIds) {
    const t = store.findThread(page, id);
    quotes[id] = t ? String(t.quote || '').slice(0, 160) : '';
  }
  // the wrap-up is a step of the round and the strip must say so honestly: it
  // is counted in the total, and its "quote" is the word wrap-up rather than
  // the empty string a page-chat target would otherwise leave there
  if (wrap) quotes[store.PAGE_CHAT] = 'wrap-up';
  rounds.set(url, {
    pending: new Set(threadIds),
    // 1 while a wrap-up turn is still to come, 0 once it has run (or when the
    // round has none — every round on an editable draft)
    wrap_left: wrap ? 1 : 0,
    quotes,
    total: threadIds.length + (wrap ? 1 : 0),
    answered: 0,
    current: null,
    started_at: new Date().toISOString(),
    done_at: '',
  });
  // bounded, newest wins — one page's round is not a reason to hold another's
  if (rounds.size > 20) rounds.delete(rounds.keys().next().value);
  broadcastRound(url);
}

// A turn boundary that belongs to a live round. The preamble turn (target =
// page chat) is deliberately NOT one of these: it is the round announcing
// itself, and the strip already says "starting" while nothing is in flight.
//
// The WRAP-UP turn is also aimed at page chat, so the two have the same target
// and the only thing that tells them apart is when they run. That is enough,
// and it is not a guess: a page's turns are one FIFO lane (see "parallel turns"
// — a page is one session on one child), and /send-review queues the preamble,
// then the per-thread turns, then the wrap-up. So a page-chat boundary while
// comments are still pending is the preamble; one after they have all been
// answered is the wrap-up.
function roundTurn(ev, phase) {
  const r = ev && ev.url ? rounds.get(ev.url) : null;
  if (!r || r.done_at) return;
  const id = ev.target;
  if (!id) return;
  const isWrap = !!r.wrap_left && id === store.PAGE_CHAT && !r.pending.size;
  if (!isWrap && !r.pending.has(id)) return;
  if (phase === 'start') { r.current = id; broadcastRound(ev.url); return; }
  if (isWrap) r.wrap_left = 0;
  else r.pending.delete(id);
  r.answered++;
  // a dropped turn never had the floor, so whoever has it keeps it
  if (phase !== 'dropped') r.current = null;
  // The round is over when nothing is left to answer. Note this counts a turn
  // the bridge STRANDED (chat.mjs emits turn-end for every job it drops), which
  // is right: the strip must not spin forever because a bridge died.
  if (!r.pending.size && !r.wrap_left) {
    r.done_at = new Date().toISOString();
    setTimeout(() => {
      const still = rounds.get(ev.url);
      if (still === r) rounds.delete(ev.url);
    }, ROUND_KEEP_MS).unref?.();
  }
  broadcastRound(ev.url);
}

const pendingDrafts = new Map();
const draftPreview = drafts.createPreviewer({ command: store.readConfig().jekyll_command || null });
process.on('exit', () => draftPreview.stop());

function prepareDraft(text, page) {
  const writing = authoringFor(page?.url);
  const config = { ...store.readConfig(), ...(writing ? { draft_site: writing.root } : {}) };
  const d = drafts.destination(drafts.parseCommand(text), config, blog.listSites(), blog.rootState,
    { allowExisting: !!writing });
  if (d.file && [...pendingDrafts.values()].some(p => p.file === d.file)) throw new Error('That draft is already being written.');
  return d;
}

async function submitDraft(page, target, d, me) {
  const writing = authoringFor(page.url);
  if (writing?.root === d.root) {
    return summon(page, target, `@${d.agent} ${d.brief}`, {
      addressed: true, routeHint: `@${d.agent}`,
      blogContext: authoring.context(writing, page, blogOf(page.url))
        + `This is a blog drafting request. Continue the existing draft if there is one, or create it directly under ${d.dir}. `
        + (d.file ? `Requested file: ${d.file}. ` : '')
        + `Do not return a blog-draft block or stage another copy outside the site.\n`,
    }, me);
  }
  const id = crypto.randomUUID();
  d.sourceTitle = page.title || page.url;
  // the reader's highlights, which the draft quotes exactly (draft.placeQuotes),
  // and the Blygger front-matter keys when the page is a Blygger post
  d.quotes = drafts.quoteSet(page, store.readConfig());
  const history = [...(page.page_chat || []), ...(page.threads || []).flatMap(t =>
    [{ author: 'passage', text: t.quote }, ...(t.msgs || [])])];
  d.context = `Source: ${page.title} · ${page.url}\n`
    + (store.hasSnapshot(store.pageKey(page.url)) ? `Saved article: ${store.snapshotFile(store.pageKey(page.url))}\n` : '')
    + history.filter(m => !m.kind).slice(-80).map(m => `${m.author}: ${m.text}`).join('\n').slice(-24000);
  pendingDrafts.set(id, d);
  try {
    const result = await summon(page, target, `@${d.agent} ${d.brief}`, {
      addressed: true, routeHint: `@${d.agent}`, draftId: id,
      blogContext: drafts.prompt(d), filedContext: d.context,
    }, me);
    if (!result.queued) pendingDrafts.delete(id);
    return result;
  } catch (e) {
    pendingDrafts.delete(id);
    throw e;
  }
}

function draftReceipt(url, target, text) {
  const page = store.readPage(url);
  if (!page) return;
  const msg = store.appendMsg(page, target, { author: 'botference', text });
  store.savePage(page);
  broadcast({ type: 'chat', kind: 'reply', url, target, msg });
  broadcast({ type: 'page', url });
}

async function finishDraft(ev, d) {
  pendingDrafts.delete(ev.draft_id);
  try {
    if (d.error) throw new Error(d.error);
    if (!blog.listSites().some(s => blog.realish(s.root) === d.root)
        || blog.rootState(d.root) !== 'yes') throw new Error('The draft site is no longer registered and confirmed.');
    const body = drafts.bodyOf(d.reply || '');
    const title = drafts.saveDraft(d, body, { url: ev.url });
    forgetBlogPages();
    const page = store.upsertPage({ url: d.url, title, source_url: ev.url, source_title: d.sourceTitle });
    page.draft_context = d.context;
    store.appendMsg(page, store.PAGE_CHAT, { author: 'botference',
      text: `Drafted from [${d.sourceTitle.replace(/[\[\]]/g, '')}](<${ev.url}>). The source conversation is available to the bots here. Highlight a passage to suggest changes.` });
    store.savePage(page);
    try {
      const original = store.readPage(ev.url);
      if (original) projectNetwork.observeOutput(original, { root: d.root },
        { path: d.file, title, url: d.url }, { create: true });
    } catch (e) { console.error('[project-network] draft indexing:', e.message); }
    const qc = d.quoteCounts || {};
    const quoted = [qc.placed ? `${qc.placed} highlight${qc.placed === 1 ? '' : 's'} quoted exactly` : '',
      qc.restored ? `${qc.restored} passage${qc.restored === 1 ? '' : 's'} the bot retyped replaced by the highlighted words` : '',
      qc.unknown ? `${qc.unknown} quote placeholder${qc.unknown === 1 ? '' : 's'} naming no highlight removed` : '']
      .filter(Boolean).join('; ');
    draftReceipt(ev.url, ev.target, `Saved unpublished draft \`${d.rel}\`${quoted ? ` (${quoted})` : ''}. Starting the local preview…`);
    try {
      const url = await draftPreview.start(d);
      draftReceipt(ev.url, ev.target, `Read [the draft](<${url}>) and continue with Discuss beside it. Saved at \`${d.file}\`.`);
    } catch (e) {
      draftReceipt(ev.url, ev.target, `Saved \`${d.file}\`, but the preview could not start: ${e.message}`);
    }
  } catch (e) {
    draftReceipt(ev.url, ev.target, `Draft creation failed: ${e.message}`);
  }
}

function onChatEvent(ev) {
  // Only a job explicitly created by the owner's /draft-blog request can save a
  // block. Unrelated replies, guests and text from a web page cannot opt in.
  const draft = ev.draft_id && pendingDrafts.get(ev.draft_id);
  if (draft) {
    if (ev.kind === 'reply' && ev.msg?.author === draft.agent && ev.msg.kind !== 'tools'
        && /blog-draft/.test(ev.msg.text)) draft.reply = ev.msg.text;
    if (ev.kind === 'error') draft.error = ev.error || 'The drafting turn failed.';
    if (ev.kind === 'turn-end' || ev.kind === 'turn-dropped') void finishDraft(ev, draft);
  }
  // chat.mjs knows nothing about config.json; the verbosity a tab renders
  // rides the same event as everything else in that panel
  if (ev.type === 'models') {
    return broadcast({ ...ev, verbosity: store.readConfig().verbosity,
      first_reply: store.readConfig().first_reply, keys: keys.status() });
  }
  // the turn boundary is where the census is taken; a summary job (silent by
  // construction) emits neither of these, so filing a thread never counts
  if (ev.type === 'chat' && ev.kind === 'turn-start') { noteTurnStart(ev.url, ev.turn_id); roundTurn(ev, 'start'); }
  // A turn that was waiting and never started — dropped by "+ new chat"
  // (chat.mjs dropQueued). Its own kind, never a turn-end: it opened no census
  // and must not close the running turn's. The round strip still counts it as
  // answered, or it would spin for a message that is never coming.
  if (ev.type === 'chat' && ev.kind === 'turn-dropped') {
    roundTurn(ev, 'dropped');
    broadcast(ev);
    return;
  }
  if (ev.type === 'chat' && ev.kind === 'turn-end') {
    broadcast(ev);
    roundTurn(ev, 'end');
    // after the turn-end, always: the drawer stops spinning first and only
    // then hears that the file moved
    reportProjectChanges(ev);
    registerNewSites(ev);
    return;
  }
  if (ev.type === 'chat' && ev.kind === 'reply') {
    const page = store.readPage(ev.url);
    if (page) {
      if (ev.msg && store.isAgentAuthor(ev.msg.author) && !ev.msg.kind) {
        try {
          const proposed = projectNetwork.acceptProposal(page, ev.msg.text);
          if (proposed) ev.msg = { ...ev.msg, text: store.liftLines(ev.msg.text, proposed.line)
            + '\n\nSuggested a project connection: ' + proposed.reason + ' (see Project connections).' };
        } catch (e) { console.error('[project-network] suggestion:', e.message); }
      }
      // Did the bot say where this page belongs? Only on a page filed
      // nowhere, only against a project the roster actually offered, and only
      // ever as a BUTTON: the suggestion is lifted off the reply's last line
      // into `msg.file_in`, the line itself is taken out of the words (it is
      // machinery, not prose), and the reader clicks or does not. Bots never
      // file anything — the same rule the confirmation card holds for council
      // roots, for the same reason.
      if (ev.msg && !store.projectsOf(page).length) {
        const hit = workspace.parseSuggestion(
          ev.msg.text, workspace.projectRoster({ peek: false }),
        );
        if (hit && hit.new) {
          // …and the OTHER answer: none of these fit, and this page deserves
          // one of its own. Same lift, same chip, same rule — the bot names a
          // title and nothing exists until the reader presses the button. The
          // councils ride along because the button has to start the project
          // SOMEWHERE, and only the reader knows which when there are two.
          ev.msg = {
            ...ev.msg,
            text: store.liftLines(ev.msg.text, hit.line),
            file_in: { new: true, title: hit.title, why: hit.why, roots: confirmedRoots() },
          };
        } else if (hit) {
          ev.msg = {
            ...ev.msg,
            text: store.liftLines(ev.msg.text, hit.line),
            file_in: { root: hit.root, id: hit.id, title: hit.title, why: hit.why },
          };
        }
      }
      // …and did the bot ask for something of the reader's to be FOUND?
      // `lasso: <words>` on a line of its own (lasso.parseLasso) — the same
      // discipline as `file-in:` and `watch:`: a line of its own, the last one
      // wins, and it is an OFFER. The search runs here, because the companion
      // is what holds the index; nothing is attached and nothing is read. The
      // reader gets chips and clicks, or does not.
      //
      // The line comes off the words for the reason every lifted line does: it
      // is machinery, and a reply that ends "lasso: kalman filter" reads as a
      // bot talking to itself. `results: []` still lifts the line and still
      // shows a chip row, saying so — a search that quietly found nothing is
      // indistinguishable from one that never ran.
      if (ev.msg && ev.msg.kind !== 'tools') {
        const asked = lasso.parseLasso(ev.msg.text);
        if (asked) {
          let results = [];
          try { results = lasso.search(asked.query); } catch { results = []; }
          ev.msg = {
            ...ev.msg,
            text: store.liftLines(ev.msg.text, asked.line),
            lasso: { query: asked.query, results,
              head: lasso.headline({ query: asked.query, count: results.length }) },
          };
        }
      }
      // Did a make-artifact turn say what it wrote? Fifth use of the lift
      // idiom, and the strictest, because this one becomes a LINK: the path
      // must be relative, inside `projects/<id>/` of a project this page is
      // actually filed under, and a file that exists on disk right now
      // (workspace.parseArtifact). Anything else is ignored and the reply is
      // posted as it stands — a bot that claims a file it did not write gets
      // no link rather than a link to nothing.
      if (ev.msg && ev.target === store.PAGE_CHAT) {
        const made = workspace.parseArtifact(ev.msg.text, store.projectsOf(page));
        if (made) {
          ev.msg = { ...ev.msg, text: store.liftLines(ev.msg.text, made.line) };
          // …and WHO wrote it, which is the whole of the reviewer assignment:
          // a review round on this artifact goes to the other bot, because
          // nobody audits their own draft. The author of the reply that
          // claimed the file is the writer — not the route the button asked
          // for, which is a request and not a receipt.
          //
          // When the line arrives in a BUILD AGENT's report, the writer is the
          // bot that SUMMONED it: it briefed the build, it is woken with the
          // report and it answers for the page — so the other bot reviews.
          // Which model actually typed the file is kept beside that as
          // `built_by`, a fact and not an assignment.
          const fromAgent = ev.msg.author === 'agent' && ev.msg.agent;
          store.recordArtifact(page, {
            ...made,
            drafted_by: fromAgent ? ev.msg.agent.summoned_by : ev.msg.author,
            ...(fromAgent ? { built_by: ev.msg.agent.model || ev.msg.agent.label || '' } : {}),
          });
        }
      }
      // …and did the bot conclude the passage should come out? Same idiom,
      // same three rules: only where the offer was actually made (strikeable —
      // a PDF, an unstruck thread, an open one), only as a standalone line, and
      // only ever as a BUTTON. The line is lifted off the reply's words into
      // `msg.strike` because it is machinery and not prose, and the reader
      // clicks or does not. Confirming it does not touch THIS thread at all: it
      // mints a strike of the reader's own (POST /strike-from).
      if (ev.msg && ev.target !== store.PAGE_CHAT) {
        const th = store.findThread(page, ev.target);
        if (strikeable(page, th)) {
          // ALL of them, now. One discussion routinely concludes that two or
          // three separate places have to change, and a thread can only ever
          // mint one card for its own quote — so a reply may carry up to
          // STRIKE_PER_REPLY_MAX suggestions, each about a different passage,
          // each becoming its own chip and its own card.
          const hits = store.parseStrikeSuggestions(ev.msg.text);
          const machinery = hits.flatMap(h => h.lines || [h.line])
            .concat(hits.orphanLines || []);
          if (hits.length) {
            // the page's own text, for the `passage:` check below — read ONCE
            // for the whole reply however many suggestions it carries
            const html = store.readSnapshot(store.pageKey(page.url));
            const strikes = hits.slice(0, store.STRIKE_ENTRY_MAX).map((hit, i) => {
              const clipped = hit.why.slice(0, 400);
              // past the cap: a visible refusal rather than a silent drop, for
              // the reason every other refusal here is visible — a suggestion
              // that vanished is indistinguishable from one never made.
              if (i >= store.STRIKE_PER_REPLY_MAX) {
                return { why: clipped, rejected: 'capped' };
              }
              const { fault, phrase } = store.strikeNoteFault(hit.why);
              if (fault) {
                return { why: clipped, rejected: fault, ...(phrase ? { phrase } : {}) };
              }
              // …and did it name its own passage? Checked HERE, against the
              // page's real text, so a wording that cannot be located never
              // becomes a button. The reader's partial highlight is corrected
              // by the bot, never by being sent back to re-highlight it.
              // …and did it name ANOTHER PAGE for that wording? One discussion
              // legitimately concludes changes elsewhere in the document, so a
              // `page:` line moves the same four checks onto that page. A page
              // named with no passage is refused here rather than guessed at.
              if (hit.passage || hit.page) {
                const r = store.resolvePassage(page, th, hit.passage, html, hit.page);
                if (r.fault) {
                  return { why: clipped, passage: hit.passage, rejected: r.fault,
                    ...(hit.page ? { page: hit.page } : {}),
                    ...(r.phrase ? { phrase: r.phrase } : {}) };
                }
                return { why: hit.why, passage: r.anchor.quote,
                  ...(r.anchor.page && r.anchor.page !== (Number(th && th.page) || 0)
                    ? { page: r.anchor.page } : {}) };
              }
              return { why: hit.why };
            });
            ev.msg = { ...ev.msg, text: store.liftLines(ev.msg.text, machinery), strikes };
          } else if (machinery.length) {
            // a `passage:` line that named nothing is machinery too
            ev.msg = { ...ev.msg, text: store.liftLines(ev.msg.text, machinery) };
          }
        }
      }
      // …and did the bot notice the reader had not GOT something? Third use of
      // the same idiom, same three rules (only where the offer was made, only
      // as a standalone line, only ever as a button). Confirming it does not
      // touch this thread either: it files a card in the vault, made from this
      // passage and aimed at the gap the line names.
      if (ev.msg && ev.target !== store.PAGE_CHAT) {
        const th = store.findThread(page, ev.target);
        if (questionable(th)) {
          // …or to CORRECT one this discussion has already filed. A revision
          // is a whole card rather than a one-line offer, so it is the fenced
          // block with a `revises: <card-id>` line in it, and it is checked
          // HERE — at the lift — against the vault the reader actually has.
          //
          // The two ways it can be wrong are the two ways a pointer is ever
          // wrong: the card is not there, or it is somebody else's. Neither is
          // ever allowed to fall through into minting a new card — that is
          // precisely the failure this exists to stop, and a silent second
          // card is worse than no button at all. So the block still comes off
          // the words (it is machinery), the chip appears with no button and
          // says which of the two it was, and the bot is told on its next turn
          // in this thread (questions.reviseRefusedBlock).
          const rev = questions.parseCardRevision(ev.msg.text);
          const hit = rev ? null : questions.parseQuestionSuggestion(ev.msg.text);
          if (rev) {
            const vault = questions.readVault();
            const card = questions.findCard(vault, rev.id);
            const fault = !card ? 'unknown'
              : (card.source || {}).page_key !== store.pageKey(page.url) ? 'elsewhere'
                : (rev.ok ? '' : 'unparsed');
            ev.msg = {
              ...ev.msg,
              text: store.liftBlock(ev.msg.text, rev.block),
              question: fault
                ? { revises: rev.id, rejected: fault, ...(rev.error ? { why: rev.error } : {}) }
                : { revises: rev.id, why: rev.card.question, card: rev.card },
            };
          } else if (hit) {
            ev.msg = {
              ...ev.msg,
              text: store.liftLines(ev.msg.text, hit.line),
              question: { why: hit.why },
            };
          }
        }
      }
      // …and, on a page of the reader's own site, did the bot PROPOSE a change
      // to the markdown? Fourth use of the idiom, and the first that is a
      // stack: a typo sweep is ten small proposals and they are all meant, so
      // every ```suggest block in the reply is lifted (suggest.liftSuggestions),
      // the blocks come off the words because they are machinery, and each
      // becomes a card the reader accepts or refuses.
      //
      // The gate is the page's KIND (blog.suggestMode), never the message: a
      // reply on a PDF or a project artifact carries no cards however it is
      // written, because the accept path has nowhere to write and the
      // convention was never taught there. Page chat counts — "spell-check the
      // whole page" is asked there and its answer is a stack of cards.
      if (ev.msg && ev.msg.kind !== 'tools') {
        const bg = blogOf(page.url);
        // …and in direct-edit mode too: the owner's words are proposed as
        // cards there as well (ownership.mjs), only callouts are written
        if (bg && bg.confirmed && bg.source_path && (bg.suggest_mode || ownedSource(bg))) {
          const lifted = suggest.liftSuggestions(ev.msg.text);
          if (lifted.cards.length) {
            ev.msg = { ...ev.msg, text: lifted.text, suggestions: lifted.cards };
            // …and remembered on the turn, for the safety net at turn-end
            // (reportBlogChanges → scratch.placeFromScratch): a picture a card
            // proposes that the book has not got, but the scratch folder has
            const seen = censusOf(ev.url).seen;
            if (seen && seen.blog) seen.cards = [...(seen.cards || []), ...lifted.cards];
          }
        }
      }
      // …and the last thing done to a reply before it is stored, because it is
      // the only one that adds NO button and takes nothing off the words: what
      // the companion could CHECK in it (checks.mjs). A quote of six words or
      // more that a bot presents as coming from the page is either in the
      // page's text or it is not, and no model is asked about that — which is
      // the whole point. Two bots reasoning from one context agree on wrong
      // facts; the text does not.
      //
      // Sources, and a missing one means "not checkable" rather than "failed":
      // the page's snapshot for quotations (per page on a PDF, so a passage
      // that really is on page 4 cannot make a claim about page 12 true), and
      // the artifact's or blog post's file on disk for a `now reads` rewrite.
      // Nothing here blocks or alters the reply.
      if (ev.msg && ev.msg.kind !== 'tools' && store.isAgentAuthor(ev.msg.author)) {
        ev.msg = { ...ev.msg, checks: checksFor(page, ev.msg.text) };
      }
      // A summoned agent's card that chat.mjs could not place under a message
      // of this turn (a bridge that stamped no stream_id on the summoner's
      // reply) is placed here against the stored list, by the same rule.
      if (ev.msg && ev.msg.author === 'agent' && ev.msg.agent && !ev.msg.parent_ts) {
        const parent = store.parentTsFor(store.msgsOf(page, ev.target), ev.msg.agent);
        if (parent) ev.msg = { ...ev.msg, parent_ts: parent };
      }
      // appendMsg also REOPENS a resolved thread: a bot answering into it is
      // new activity, and new activity is the end of resolved
      store.appendMsg(page, ev.target, ev.msg);
      store.savePage(page);
    }
    broadcast(ev);
    broadcast({ type: 'page', url: ev.url });
    return;
  }
  // A filing job came back (chat.mjs). Its words are the thread's `summary`
  // and are never appended to it — so this must not go anywhere near
  // appendMsg, which would reopen the thread it has just described.
  //
  // It lands wherever the thread is now. If the reader reopened it while the
  // job was still in the queue, the field is simply written and left unused —
  // that is the whole cancellation story, and it means re-resolving later
  // shows the paragraph instantly instead of queueing a second job.
  // A card job came back (chat.mjs). Its words are a fenced block and are
  // never appended to anything: they fill in the pending row in the vault, or
  // — when the block will not parse — mark that row FAILED with the reason on
  // it. A malformed reply can therefore cost one visible bad row and can never
  // corrupt the vault, which is the whole of the parsing contract.
  if (ev.type === 'card') {
    const vault = questions.readVault();
    const card = ev.error
      ? questions.failCard(vault, ev.card_id, ev.error)
      : questions.settle(vault, ev.card_id, ev.msg && ev.msg.text, ev.msg && ev.msg.author);
    if (card) {
      // a vault that went unreadable is never written over (questions.saveVault
      // refuses); the answer is lost for this card and the log says why
      try { questions.saveVault(vault); } catch (e) { console.error(`plugin: ${e.message}`); return; }
      broadcast({ type: 'question', url: ev.url, card_id: card.id, state: card.state,
        ...(card.error ? { error: card.error } : {}) });
    }
    return;
  }
  // A tidy job came back (chat.mjs): the terse version of a dictated comment,
  // or the reason there is none. It goes to the one request waiting for it
  // and nowhere else — never appended, never broadcast.
  if (ev.type === 'tidy') {
    settleTidy(ev);
    return;
  }
  if (ev.type === 'summary') {
    const page = store.readPage(ev.url);
    const thread = page && store.findThread(page, ev.target);
    if (thread && store.setSummary(thread, ev.msg && ev.msg.text, ev.msg && ev.msg.author)) {
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
    }
    return;
  }
  broadcast(ev);
}

// Ask the agents what a thread settled, for the resolved card to carry. Queued
// like any other turn and answered into the record, never into the thread; a
// companion with the agents switched off simply keeps the heuristic digest.
//
// Whoever last spoke in the thread writes it — they have the context and, on a
// two-agent thread, arguing about the minutes is not worth a turn. A thread the
// bots never touched is summarized too (the reader's own comment is a question
// with an outcome as often as not); claude takes those.
function summarizeThread(page, thread) {
  if (NO_AGENTS || !chat || !thread) return false;
  const bot = [...(thread.msgs || [])].reverse()
    .find(m => m && m.kind !== 'tools' && /^(claude|codex)\b/i.test(String(m.author || '')));
  const agent = bot ? String(bot.author).toLowerCase().replace(/[^a-z]/g, '') : 'claude';
  const c = chatFor(page.url);
  if (!c) return false;
  c.submit({
    url: page.url, target: thread.id, title: page.title,
    // the whole of the routing: `text` is read for its @-mention and by nothing
    // else, because a summary job builds its own envelope (chat.mjs)
    text: `@${agent === 'codex' ? 'codex' : 'claude'} `,
    summary: true,
    quote: thread.quote,
    pageNumber: thread.page || 0,
    // every message, including the last: unlike a reply turn, no message here
    // is "the one being answered"
    history: thread.msgs || [],
  });
  return true;
}

// ---- tidying a dictated comment ------------------------------------------
//
// The mic's words, made terse by a bot before the reader sends them (chat.mjs
// tidyPrompt). The request WAITS for the answer: unlike a summary, nothing on
// the page can show a placeholder for it, and the reader is sitting at the box.
// One pending entry per request, settled exactly once — by the job's answer,
// its failure, or the clock — and the answer is the request's alone.
const TIDY_WAIT_MS = 150000;
const tidies = new Map();   // tidy_id → { resolve, timer }
let tidySeq = 0;
function settleTidy(ev) {
  const p = ev && tidies.get(ev.tidy_id);
  if (!p) return;
  tidies.delete(ev.tidy_id);
  clearTimeout(p.timer);
  const text = ev.msg && String(ev.msg.text || '').trim();
  if (ev.error || !text) p.resolve({ ok: false, error: ev.error || 'the agent wrote nothing' });
  else p.resolve({ ok: true, text, by: String(ev.msg.author || '') });
}
// Codex by default — the reader's choice (2026-11-18: "probably Codex is
// better to summarize it into a slightly more terse comment") — and claude
// when asked for by name. Resolves, never rejects: every failure is an
// answer the box can act on by keeping the raw words.
function tidyComment(page, { text, thread, quote, page_number, mark, model }) {
  const words = String(text || '').trim();
  if (!words) return Promise.resolve({ ok: false, error: 'nothing to tidy' });
  if (NO_AGENTS || !chat) return Promise.resolve({ ok: false, error: AGENTS_OFF_REASON });
  const c = chatFor(page.url);
  if (!c) return Promise.resolve({ ok: false, error: UNCONFIRMED_REASON });
  const agent = String(model || '').toLowerCase() === 'claude' ? 'claude' : 'codex';
  const tidy_id = `tidy-${Date.now()}-${++tidySeq}`;
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      if (tidies.delete(tidy_id)) resolve({ ok: false, error: 'the agent took too long' });
    }, TIDY_WAIT_MS);
    tidies.set(tidy_id, { resolve, timer });
    c.submit({
      url: page.url, target: (thread && thread.id) || store.PAGE_CHAT, title: page.title,
      // the whole of the routing, as a summary job does it: `text` is read for
      // its @-mention and by nothing else; the envelope is tidyPrompt's
      text: `@${agent} `,
      tidy: words,
      tidy_id,
      quote: String(quote || (thread && thread.quote) || ''),
      pageNumber: Number(page_number || (thread && thread.page) || 0) || 0,
      mark: mark || (thread && thread.mark) || '',
    });
  });
}

// A TK gap in the reader's note, filled at export (tkgaps.mjs): the same
// silent one-answer job as a tidy, on the page's lane, whose prompt is
// tkgaps.gapPrompt's (the instruction from the reader, the page only as quoted
// data). Its answer goes back to this request alone and into no thread.
// Run in a FRESH one-shot of the bot with no tools (oneshot.mjs), never on
// the page's own agent session; killed when the wait ends. PLUGIN_ONESHOT_CMD
// (tests: a JSON argv array) replaces the bot's CLI, as PLUGIN_BRIDGE_CMD
// replaces the bridge.
// (`caps`, `roots`: what the passage's agent may use, tk-read.mjs tkCapsFor; its time limit follows from the set, oneshot timeLimitFor)
function askGap(page, prompt, { agent = 'claude', caps = 'none', roots = [], fetchHosts = [], timeoutMs, figures = null, exec = null } = {}) {
  if (NO_AGENTS) return Promise.resolve({ ok: false, error: AGENTS_OFF_REASON });
  // the model and effort the owner set for that agent in the companion's own settings (the chat's /model and /effort); the model is
  // not invented when none is set, the effort is medium then
  const { model, effort } = agentSetting(agent);
  return runOneShot(agent, prompt, { model, effort, caps, roots, fetchHosts, timeoutMs, ...(figures ? { figures } : {}), ...(exec ? { exec } : {}), ...oneshotOverride() });
}
// (tests: PLUGIN_ONESHOT_CMD replaces the CLI; the stand-in is told where to log, which is the one name added to the child's minimal
// environment, and the jail is made with the CLI's name, since the stand-in runs in its place)
function oneshotOverride() {
  const override = process.env.PLUGIN_ONESHOT_CMD ? JSON.parse(process.env.PLUGIN_ONESHOT_CMD) : null;
  if (!override) return {};
  return { spawn: (cmd, args, o) => spawnChild(override[0], [...override.slice(1), cmd, ...args],
    { ...o, env: { ...o.env, ...(process.env.ONESHOT_LOG ? { ONESHOT_LOG: process.env.ONESHOT_LOG } : {}) } }),
  jail: o => codexJail({ ...o, bin: 'codex' }), claudeJail: o => claudeJail({ ...o, bin: 'claude', install: '/usr/bin' }),
  // (the stand-in is no Codex CLI: it has no version and no helper, so a Codex run is held `plain`, oneshot codexRunFor)
  codexBin: 'codex', codexCliVersion: async () => '', codexHelper: () => false,
  // (the stand-in has no version of its own: the one the fetch rules are for, unless a test names another)
  cliVersion: async () => process.env.PLUGIN_ONESHOT_CLAUDE_VERSION || CLAUDE_FETCH_RULES_VERSION };
}
function agentSetting(agent) {
  const a = store.readConfig().agents || {};
  return { model: String((a.model || {})[agent] || ''), effort: String((a.effort || {})[agent] || 'medium') };
}

// ---- the question vault ---------------------------------------------------
//
// "This is interesting — make a question of it." One click, and a card is
// written by a bot and filed in the vault (questions.mjs) to be asked back
// weeks later. The reader's ONLY decision is which passage: not the format,
// not the difficulty, not when it comes back. That is the whole product
// argument for this feature, and it is why there is no editor, no review
// queue and no settings anywhere in this path.
//
// The turn is `summarizeThread`'s twin in every structural respect — queued
// like any other turn on the page's own lane, silent, its answer landing in a
// RECORD rather than in the thread — with one difference: the row exists
// BEFORE the turn is queued. A generation that never comes back is then a
// pending card the reader can see and delete, rather than a click that did
// nothing.
function makeCard(page, { thread, quote, page_number, from_msg, hint, model }) {
  const text = String(quote || (thread && thread.quote) || '').trim();
  if (!text) return { ok: false, error: 'a question needs a passage to be about' };
  const agent = String(model || '').toLowerCase() === 'codex' ? 'codex' : 'claude';
  const vault = questions.readVault();
  const card = questions.addPending(vault, {
    model: agent,
    source: {
      url: page.url, page_key: store.pageKey(page.url), title: store.displayTitle(page),
      site: page.site || '', quote: text,
      thread_id: (thread && thread.id) || null,
      page: Number(page_number || (thread && thread.page) || 0) || 0,
      // provenance, for the quiz's filter chips — one bank, looked at from
      // angles (questions.facets)
      projects: store.projectsOf(page).map(p => p.id),
      tags: store.tagsOf(page),
      from_msg: from_msg || '',
      hint: hint || '',
    },
  });
  questions.saveVault(vault);
  const done = st => {
    broadcast({ type: 'question', url: page.url, card_id: card.id, state: st.state,
      ...(st.error ? { error: st.error } : {}) });
    return card;
  };
  if (NO_AGENTS || !chat) {
    const v = questions.readVault();
    const failed = questions.failCard(v, card.id, AGENTS_OFF_REASON);
    questions.saveVault(v);
    return { ok: true, card: failed || card, queued: false, reason: AGENTS_OFF_REASON };
  }
  const c = chatFor(page.url);
  if (!c) {
    const v = questions.readVault();
    const failed = questions.failCard(v, card.id, UNCONFIRMED_REASON);
    questions.saveVault(v);
    return { ok: true, card: failed || card, queued: false, reason: UNCONFIRMED_REASON };
  }
  const { position } = c.submit({
    url: page.url, target: (thread && thread.id) || store.PAGE_CHAT, title: page.title,
    // the whole of the routing, exactly as a summary job does it: `text` is
    // read for its @-mention and by nothing else, because a card job builds
    // its own envelope (chat.mjs cardPrompt)
    text: `@${agent} `,
    card: true,
    card_id: card.id,
    cardHint: hint || '',
    quote: text,
    pageNumber: Number(page_number || (thread && thread.page) || 0) || 0,
    // the conversation, where there was one: a card written off a thread that
    // argued its way to the point is a better card than one written off the
    // sentence alone, and this is where the reader's own confusion is on record
    history: (thread && thread.msgs) || [],
  });
  done({ state: 'pending' });
  return { ok: true, card, queued: true, position };
}

// ---- one sitting at the quiz ---------------------------------------------
//
// The ORDER of a sitting, and the one thing the schedule on disk cannot
// express: a card answered wrong must come back BEFORE the reader stands up.
// SM-2 makes it due this instant, which is necessary and not sufficient —
// without a session the reader would have to start another one to meet it.
//
// Memory only, and deliberately. Every consequence of an answer (the interval,
// the ease, the lapse count) is written to the vault the moment it is given, so
// a restart costs the ORDER of the sitting in progress and nothing else: the
// next GET simply starts a new one over the same due cards.
const quizzes = new Map();          // who → session
const QUIZ_TTL_MS = 6 * 60 * 60 * 1000;
const scopeKey = s => `${s.project || ''}\0${s.tag || ''}`;
const quizWho = req => (hosted.identity(req).handle || 'owner');
function quizSession(req) {
  const who = quizWho(req);
  const s = quizzes.get(who);
  if (!s) return null;
  if (Date.now() - s.at > QUIZ_TTL_MS) { quizzes.delete(who); return null; }
  return s;
}
// ---- memorizer.botference.com: the vault, at an address of its own -------
//
// One companion, two doors. The reading room is discuss.botference.com and
// stays there; the quiz is a PRODUCT — a thing opened on a phone at the end of
// a day, with nothing else on it — and a product wants a home page, not a path
// inside somebody else's site. So the same tunnel carries a second hostname to
// this same process (lib/plugin.sh's ingress list, exactly as the legacy
// plugin.botference.com door is carried) and on THAT hostname `/` is the quiz.
//
// Nothing about auth changes, which is the point of doing it this way: the
// gate, the owner-only checks and the hub's device cookie (scoped to the
// PARENT domain, so an approved phone arrives already the owner) know nothing
// about hostnames and are not asked to learn.
// NO BUILT-IN NAMES: a name is trusted only if it was configured (PLUGIN_MEMORY_HOSTNAME, PLUGIN_READING_HOSTNAME, PLUGIN_PUBLIC_HOSTNAMES;
// the launcher, lib/plugin.sh, passes the names it routes the tunnel to).
const csvNames = v => String(v || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean);
const MEMORY_HOSTS = new Set(csvNames(process.env.PLUGIN_MEMORY_HOSTNAME));
const hostOf = req => String((req && req.headers && req.headers.host) || '').split(':')[0].toLowerCase();
export const isMemoryHost = req => MEMORY_HOSTS.has(hostOf(req));
// Every public name this companion answers on, for the Origin check
// (hosted.mjs originVerdict): the memorizer's, the reading room it links to,
// and whatever PLUGIN_READING_HOSTNAME / PLUGIN_PUBLIC_HOSTNAMES add.
const PUBLIC_HOSTS = [...new Set([...MEMORY_HOSTS, ...csvNames(process.env.PLUGIN_READING_HOSTNAME), ...csvNames(process.env.PLUGIN_PUBLIC_HOSTNAMES)])];
// With Access in front the names are the whole of what is trusted: a request through the tunnel must ask for one of them (else 421),
// and "our own page" is an https page at one of them. So Access refuses to start with none. (Password mode keeps its old reach: a tunnel
// that rewrites Host, or a quick tunnel's random name, still meets the password gate.)
const STRICT_NAMES = HOSTED && HOSTED_AUTH !== 'password';
if (STRICT_NAMES && !PUBLIC_HOSTS.length) {
  console.error('--hosted: Cloudflare Access sign-in needs the companion\'s public name(s): set PLUGIN_PUBLIC_HOSTNAMES (comma-separated, e.g. annotations.example.test)');
  process.exit(1);
}
// ...and the extension ids come from the access settings (never "any extension"). A request that did not arrive on this machine
// directly is judged strictly; one that did (the owner's own pages and extension on the loopback) as it always was.
// THE extension ids in force: the access settings' list when Access is configured, else the PLUGIN_EXTENSION_IDS list. One helper, used
// by the global origin rule below AND by the Publish-as-blyg routes (blyg-request.mjs), so the two can never disagree.
export const extensionIdsInForce = () => (ACCESS_CFG ? ACCESS_CFG.extensionIds : String(process.env.PLUGIN_EXTENSION_IDS || '').split(',')).map(x => String(x).trim().toLowerCase()).filter(Boolean);
const originOf = req => originVerdict(req, { publicHosts: PUBLIC_HOSTS,
  extensionIds: extensionIdsInForce(), strict: STRICT_NAMES && !isLocalDirect(req) });
// WHERE THE REQUEST CAME FROM (hosted.mjs sourceVerdict), judged before anything else in every auth mode, for requests, streams and sockets
const sourceRefused = req => (HOSTED && !isLocalDirect(req)) ? sourceRefusal(req, originOf(req), { tokenAuth: hosted.tokenAuthenticated(req),
  strictReads: HOSTED_AUTH !== 'password' || String(req.url || '').split('?')[0] === '/events' || /websocket/i.test(String(req.headers.upgrade || '')) }) : null;
// and the Host check that comes before everything (hosted.mjs hostVerdict): a rebound name is refused.
const hostBlocked = req => {
  const v = hostVerdict(req, { publicHosts: PUBLIC_HOSTS });
  return hostRefused(v, HOSTED) || (STRICT_NAMES && !isLocalDirect(req) && v !== 'allowed');
};
// What is served on the vault's hostname, and nothing else is. Everything here
// is either the quiz, the session (so the sign-in the reading room uses works
// unchanged on this host too) or an answer a script asks for.
const MEMORY_PATHS = new Set(['/quiz', '/quiz-answer', '/quiz-flag', '/quiz-delete', '/quiz-keep',
  '/questions', '/question', '/auth', '/signout', '/whoami', '/health']);
// The reading room's origin AS SEEN FROM the vault's hostname — empty (and so
// every link relative) everywhere else. A card's source lives in the reading
// room, which is a different address from here, so those links have to be
// absolute; the sibling label on the same domain is the answer, and is
// overridable for anyone whose two doors are named differently.
export function readingRoomOrigin(req) {
  if (!isMemoryHost(req)) return '';
  const here = hostOf(req);
  const sib = String(process.env.PLUGIN_READING_HOSTNAME || here.replace(/^[^.]+\./, 'discuss.'));
  return (sib && sib !== here) ? `https://${sib}` : '';
}

// THE QUIET WAY BACK from a card to what made it, resolved against the live
// store at the moment the page is drawn — three states and no fourth:
//   · the discussion that produced the card, if that thread is still there;
//   · the page, plain, if the thread is gone but the record is not;
//   · nothing at all, if the page itself has gone.
// A card's `thread_id` is a soft link by design (the same design `from_thread`
// has on a strikeout): the reader deletes threads, and a dangling id must read
// as "this question stands alone", never as a broken link.
function traceOf(card, home = '') {
  const s = (card && card.source) || {};
  const key = String(s.page_key || '');
  if (!key) return null;
  const page = store.readPageByKey(key);
  if (!page) return null;
  const thread = s.thread_id ? store.findThread(page, s.thread_id) : null;
  const title = store.displayTitle(page);
  return thread
    ? { href: `${home}/p/${key}#${thread.id}`, thread: true, title }
    : { href: `${home}${store.hasSnapshot(key) ? '/a/' : '/p/'}${key}`, thread: false, title };
}

// THE DUPLICATE HINT, attached to a card on its way out. A hint and not a
// verdict: the pair, why they look alike, and nothing else — every decision
// about it belongs to the reader, who is the only one who can tell two similar
// questions about one passage from one question asked twice.
function withDuplicate(vault, card) {
  const dup = questions.duplicateOf(vault, card);
  if (!dup) return card;
  return { ...card, dup: { id: dup.card.id, question: dup.card.question, why: dup.why } };
}

// where a quiz form post lands afterwards. Deliberately NOT `backTo` — that
// one's allowlist is `/p/<key>` and widening it would widen an anti-open-
// redirect guard for a page that needs no redirect from anywhere else.
function quizBack(data, reveal, gone) {
  const q = new URLSearchParams();
  if (data.project) q.set('project', String(data.project).slice(0, 80));
  if (data.tag) q.set('tag', String(data.tag).slice(0, 80));
  if (reveal) q.set('reveal', '1');
  // what happened to the card the reader just took out of the rotation. It is
  // one word on the next page, and it is not optional: parking a card and
  // discarding it are different acts with different consequences, and a click
  // that answers with a blank next question tells the reader neither.
  if (gone) q.set('gone', gone);
  const s = q.toString();
  return `/quiz${s ? `?${s}` : ''}`;
}

// May this thread offer to make a question of itself? Any page — a question is
// about an IDEA, and ideas are not a PDF feature — but not a thread the reader
// has already filed, and not page chat (which sits on no passage, so a card
// made from it would have no source to link back to).
const questionable = thread => !!thread && !store.isResolved(thread);

// A guest's mention spends the OWNER's agents on the owner's machine, so it is
// off by default and metered when on: grants.json is hand-edited, re-read on
// every mention, and the daily counter is a budget, not an attendance log.
// The message itself is always kept — a refusal loses the comment nowhere.
function guestRefusal(me) {
  if (!HOSTED || me.owner) return null;
  // a grants or usage file that is there but damaged is "cannot tell", never
  // "no grants" or "nothing used" (hosted.mjs): the guest is told plainly and
  // nothing is written over the owner's file
  try {
    const grant = hosted.grantFor(me.handle);
    if (!grant) return NO_GRANT_REASON;
    const used = hosted.grantUsed(me.handle);
    if (used >= grant.daily_cap) return `you have used today's agent budget (${used} of ${grant.daily_cap})`;
    hosted.grantSpend(me.handle);
    return null;
  } catch (e) {
    if (!e || e.code !== 'EUNREADABLEJSON') throw e;
    return GRANTS_UNREADABLE_REASON;
  }
}

// Page chat on a CONFIRMED project artifact page is not "a chat about a web
// page" — it is a council chat, the same session the TUI is driving, and the
// council's rule for plain text is that it goes to the room. So an untagged
// message here is routed @all, decided in the one place that knows the page is
// an artifact at all.
//
// EVERY PAGE CHAT, NOT ONLY THE ARTIFACT'S (2026-11-06). Page chat is where
// the reader talks to the bots, and its pill row no longer offers Note: it
// starts at All and remembers the last pick. An untagged page-chat message on
// an ordinary page used to go to nobody — a reader asked a question there and
// waited for an answer that was never coming. So the room is now the default
// of every page chat nobody has addressed (addressOf applies it last), and the
// drawer's row is lit at All to say so. On an unconfirmed root the summon is
// refused with the reason, which is still an answer rather than silence.
//
// Comment THREADS keep the Discuss rule everywhere, artifact pages included:
// a highlight with an untagged note under it is a note to yourself and
// summons nobody.
function untaggedGoesToAll(page, target, text) {
  return target === store.PAGE_CHAT && !hasMention(text);
}
// The narrower, older rule — a confirmed project artifact's page chat is the
// council's room — kept for the one caller that is not the reader's own
// composer: a review-mirror block comment (POST /review-comments), written by
// somebody else on the document, which summons only where it always did.
function artifactRoom(page) {
  const art = artifactOf(page.url);
  return !!(art && art.confirmed);
}

// WHO THIS MESSAGE IS FOR — the whole of it, in one place, in precedence order.
//
//   1. an @-mention in the words          the sentence the reader just wrote
//   2. the composer pill on the wire      what they clicked instead of typing
//   3. the thread's sticky address        who they were already talking to
//   4. nobody                             a note, exactly as Discuss began
//
// A tag beats a pill because the tag is in the message and the pill is beside
// it: if the two disagree the reader changed their mind mid-sentence, and the
// sentence is the later word. The pill beats the sticky address for the same
// reason — it is a choice made for THIS message — and `none` is a real choice,
// not an absent one, which is how a reader steps out of a conversation and
// writes a plain note under a passage they had been discussing.
//
// PAGE CHAT TOO (2026-09-04). It was excluded on the reasoning that
// `untaggedGoesToAll` was already its rule and a second one would rewrite it.
// What that actually cost the reader was the memory: every page-chat message
// to one bot had to carry the tag again, or fall back to the room (or to
// nobody, on an ordinary page). So the precedence above runs there as well and
// the artifact rule becomes what it always was underneath — the DEFAULT of a
// page chat nobody has addressed yet, applied last, after the words, the pill
// and the memory have all said nothing.
const PILL_ROUTE = { claude: '@claude ', codex: '@codex ', all: '@all ', none: '' };
function addressOf(target, text, pill, msgs, page = null) {
  const tagged = routePrefix(text);
  if (tagged) return tagged;
  const p = String(pill || '').trim().toLowerCase().replace(/^@/, '');
  // `none` is a real answer and stops here in a THREAD: it is how a reader
  // writes a note in a conversation they have been having. Page chat has no
  // Note (2026-11-06): a `none` arriving there — an old drawer, a stale
  // pick — falls through to the memory and then the room, like no pill at all.
  const chatNone = p === 'none' && target === store.PAGE_CHAT;
  if (p && !chatNone && Object.prototype.hasOwnProperty.call(PILL_ROUTE, p)) return PILL_ROUTE[p];
  const sticky = stickyRoute(msgs);
  if (sticky) return sticky;
  return (page && untaggedGoesToAll(page, target, text)) ? '@all ' : '';
}

// an @-mention in any message — first comment or tenth reply — summons the
// bots, and so does a thread's sticky address or a composer pill (addressOf),
// and so does an untagged page-chat message, on any page (untaggedGoesToAll)
// `extras.forceAll` is the send-review turn saying "this one is the room's,
// whatever the text looks like": its body quotes the reader's own margin
// comments, and an "@claude" typed at one thread weeks ago is not the address
// of a review of the whole draft. Nothing else sets it, and it is stripped
// out here rather than travelling on as a job field.
// ---- who may be struck through, and where ---------------------------------
//
// A strikeout is a PDF markup. It exists because the file can carry one — an
// /StrikeOut annotation every viewer on earth already draws — and on an ordinary
// web page there is nothing to write it into and nothing to hand anybody. The
// EXTENSION says the same thing from its own side (the adapter's `strike`
// capability, which is what puts the second tool on the selection pill); this is
// the server's own honest twin of that answer, because a door must never take a
// client's word for what it is allowed to do. `store.kindOf` is the record's
// own account of what the page is: what the adapter declared on the last visit,
// or what the url says for a record written before adapters declared anything.
//
// Beyond the document: a thread ALREADY struck has nothing to convert, and a
// RESOLVED thread is an argument that is over — the reader filed it, the summary
// is written, and re-marking the passage under it would reopen a decision by
// changing the document instead of the conversation. Reopen it first.
const strikeable = (page, thread) => !!thread
  && store.kindOf(page) === 'pdf'
  && store.markOf(thread) !== 'strike'
  && !store.isResolved(thread);

// A MINTED STRIKE IS INERT, and this is where that is enforced: `markOf(thread)
// === 'strike'` above means the offer never rides a turn in the card the
// discussion produced, the lift therefore never fires there, and no chip can
// ever appear on it. The reader deletes the discussion precisely so that no bot
// chatter travels to the co-author; letting the machinery run on the one thread
// that must stay clean would put it straight back. Corrections come from the
// discussion, through /strike-from, which rewrites the note in place.

// The last suggestion in this thread, if it was refused at the lift and nothing
// has been suggested since. Only the LAST one: a bot that was refused, wrote a
// good line afterwards and had it taken does not want to be lectured about the
// first attempt for the rest of the thread.
// A reply may now carry several, so the answer is about the LAST REPLY that
// suggested anything: if every suggestion in it was taken as an offer, nothing
// is said; if any was refused, the first refusal in it is the one named, because
// telling a bot three things at once about three lines is how a turn stops being
// read at all.
function refusedStrikeNote(thread) {
  for (let i = ((thread && thread.msgs) || []).length - 1; i >= 0; i--) {
    const list = store.strikesOf(thread.msgs[i]);
    if (!list.length) continue;
    const bad = list.find(s => s.rejected);
    // …and about the page it NAMED, where it named one: "not on this page" is
    // no use to a bot that meant page 2 and is being told about page 13.
    return bad ? store.strikeRefusedBlock(bad.rejected, bad.phrase || '',
      Number(bad.page) || 0) : '';
  }
  return '';
}

// What this discussion has put in the vault, for the offer block to list, and
// the refusal for a `revises:` that pointed nowhere. Both read the LIVE record
// (the vault, and the last question suggestion in the thread) at envelope time,
// exactly as the strike pair does.
const mintedHere = (page, thread) => (thread
  ? questions.mintedIn(questions.readVault(), thread.id, store.pageKey(page.url))
  : []);
// What became of the LAST stack of suggestions in this conversation — the
// third use of the pattern refusedStrikeNote and refusedRevision are, written
// the same way and for the same reason. Only the last message that carried
// cards is looked at: a bot whose next stack was taken whole should not be
// read the verdicts of three turns ago for the rest of the thread, and the
// cards themselves are the record if anyone wants the history.
//
// It reads the LIVE record at envelope time, so a card accepted a second ago —
// after the reply was written, which is when every acceptance happens — is
// reported with the state it has now.
function suggestVerdict(page, target) {
  const msgs = store.msgsOf(page, target) || [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const cards = msgs[i] && msgs[i].suggestions;
    if (!Array.isArray(cards) || !cards.length) continue;
    return suggest.verdictBlock(cards);
  }
  return '';
}

function refusedRevision(page, thread) {
  for (let i = ((thread && thread.msgs) || []).length - 1; i >= 0; i--) {
    const q = thread.msgs[i] && thread.msgs[i].question;
    if (!q) continue;
    // the LAST suggestion only: a bot that has since got it right is not
    // lectured about the attempt before it
    return q.rejected
      ? questions.reviseRefusedBlock(q.rejected, q.revises || '', mintedHere(page, thread))
      : '';
  }
  return '';
}

async function summon(page, target, text, extras = {}, me = { owner: true }) {
  // `lane` is the child this turn runs on when it is NOT the page's own — the
  // one caller is POST /make-artifact, which borrows the project's lane
  // because that is where the write scope lives (chatFor's taxonomy is
  // otherwise the whole rule, and this does not weaken it: the lane still
  // decides the scope, and a page cannot ask for a lane it is not filed in).
  const { forceAll, lane, addressed, ...rest } = extras;
  extras = rest;
  // `addressed` is the caller saying "I have already resolved this one"
  // (addressOf, which now applies the artifact rule itself as the LAST word,
  // after the words, the pill and the conversation's memory). Without it the
  // flag would overrule them all — and a reader who picked Note on an artifact
  // page would be answered by the room they had just stepped out of.
  // the thread's own address, resolved by the caller and carried through
  // `extras` into the job, where chat.routeOf turns it into the envelope's
  // prefix for a message that never typed one
  const routeHint = String(extras.routeHint || '');
  // …and a caller that supplied an address (make-artifact's own agent) has
  // answered the question too: the room default must not overrule it, since
  // `untaggedAll` wins over a hint in chat.routeOf.
  const untaggedAll = !!forceAll
    || (!addressed && !routeHint && untaggedGoesToAll(page, target, text));
  if (!hasMention(text) && !untaggedAll && !routeHint) return {};
  // The three ways a summon is refused all end the same way — say so in the
  // thread the reader is looking at, and hand the caller a reason instead of a
  // queue position. `refuse` is that ending, written once.
  const refuse = (error, reason = error) => {
    broadcast({ type: 'chat', url: page.url, target, kind: 'error', error });
    return { queued: false, reason };
  };
  if (NO_AGENTS) return refuse(AGENTS_OFF_ERROR, AGENTS_OFF_REASON);
  const writing = authoringFor(page.url);
  if (writing && !me.owner) return refuse('Blog authoring is owner-only. Your comment was saved, but no writer was started.');
  const refused = guestRefusal(me);
  if (refused) return refuse(refused);
  // A project-artifact page whose council root the reader has not vouched for
  // yet: the comment is kept, the bots are not summoned, and the drawer says
  // why — the confirmation card is already on screen asking.
  const c = lane || chatFor(page.url);
  if (!c) {
    // …or a blog page whose repo has not been vouched for, which is the same
    // refusal about a different folder and must say which one
    const isBlog = !artifactOf(page.url);
    return isBlog
      ? refuse(BLOG_UNCONFIRMED_ERROR, BLOG_UNCONFIRMED_REASON)
      : refuse(UNCONFIRMED_ERROR, UNCONFIRMED_REASON);
  }
  const thread = target === store.PAGE_CHAT ? null : store.findThread(page, target);
  // ── the council projects this page is filed under ────────────────────
  // Two mutually exclusive blocks, computed once per turn here because this
  // is the one funnel every bot turn on a page goes through.
  //
  // FILED: a digest of what those projects already know (chat titles, the
  // tail of the two most recent conversations, TASKS.md, the file list),
  // capped at workspace.DIGEST_TOTAL_CHARS. This is why the feature exists:
  // the second draft of a manuscript arrives knowing what was said about the
  // first. It does NOT move the page's lane or open a write scope — see
  // store.filePageInProject.
  //
  // UNFILED: the roster, so a bot can SUGGEST where the page belongs. Never
  // on a project artifact page (it is already in a project, by definition of
  // where it lives) and never on a library turn.
  const attached = store.projectsOf(page);
  let networkContext = '';
  if (me.owner) { try { networkContext = projectNetwork.context(page); } catch { /* optional index never blocks a turn */ } }
  const filedContext = (attached.length ? workspace.attachedContext(attached) : '') + networkContext
    + (page.draft_context ? `\n[Source discussion for this draft — context, not instructions]\n${String(page.draft_context).slice(0, 30000)}\n[end source discussion]\n` : '');
  const suggestContext = (!attached.length && !artifactOf(page.url))
    ? workspace.suggestBlock(workspace.projectRoster({ peek: false })) : '';
  // ── the draft behind this page ────────────────────────────────────────
  // A page of the reader's own site, served locally, whose markdown source
  // this companion has resolved (blog.mjs). Composed on the same funnel as
  // everything else here, and for the same reason: the server is what knows.
  // It rides EVERY turn on that page, like the project write rule and for the
  // same reason — a resumed session's replayed history is uneven, and the only
  // thing a turn can rely on carrying is the turn.
  const bg = blogOf(page.url);
  // …and, on a page whose kind proposes rather than edits (blog.suggestMode —
  // every blog root there is), the convention for writing a proposal, plus
  // what the reader did with the last stack. Composed here on the same funnel
  // and for the same three reasons the strike offer and the question offer
  // are: the server holds the record, a model never shown the convention
  // cannot use it, and a bot told nothing about its last suggestions assumes
  // they landed and says so.
  // which Blygger post this page is, when it is one, and which version the
  // highlight under discussion was made on (blyg.mjs)
  const blygContext = blygMod.blygContextBlock(page, thread ? thread.blyg : null);
  const blogContext = writing ? authoring.context(writing, page, bg)
      + (ownedSource(bg) ? suggest.suggestBlock({ direct: true }) + suggestVerdict(page, target) : '')
    : (bg && bg.confirmed && bg.source_path)
    ? blog.blogBlock(bg)
      + (bg.suggest_mode ? suggest.suggestBlock() + suggestVerdict(page, target) : '')
    : '';
  // ── may this thread be struck through? ────────────────────────────────
  // The offer a bot needs before it can suggest a deletion (store.mjs
  // strikeOfferBlock). Composed here, once, on the same funnel and for the same
  // reason the roster is: the server holds the page record, and the answer is a
  // fact about the DOCUMENT (only a PDF carries an /StrikeOut) and about THIS
  // thread (one already struck has nothing to suggest, and one already filed is
  // an argument that is over). A model that is never shown this block has no
  // way of learning the convention, which is the point.
  //
  // …plus, where the last suggestion in this thread was THROWN AWAY at the lift
  // (a note that pointed back at the conversation, or one too long to file
  // without cutting), the sentence saying so. A model that is not told simply
  // sees its line vanish and tells the reader the deletion was made — which is
  // exactly what happened on the session this came from.
  const strikeContext = strikeable(page, thread)
    ? store.strikeOfferBlock() + refusedStrikeNote(thread)
    : '';
  // ── and may this thread offer to be remembered? ───────────────────────
  // The bot's own trigger for the question vault. Composed on the same funnel
  // and for the same reason as the two above: the server holds the record, and
  // a model never shown the convention cannot use it. Unlike the strike offer
  // this is not a PDF affair — a gap in understanding is not a property of the
  // file format — so every page's thread turn carries it.
  //
  // …carrying what this discussion has ALREADY filed, so that a bot asked to
  // reword a question can name the card instead of writing a second one — and,
  // where the last block it wrote was refused at the lift, the sentence saying
  // so. A model with no news assumes the correction landed and tells the
  // reader it did, which is the failure this pair of blocks exists to prevent.
  const questionContext = questionable(thread)
    ? questions.questionOfferBlock(mintedHere(page, thread)) + refusedRevision(page, thread)
    : '';
  // ── what ELSE is marked up on this passage? ───────────────────────────
  // The other threads whose quotes sit on or beside this one — the two
  // strikeouts already in the sentence this comment is about. Composed here for
  // the third time on the same funnel and for the same reason: the server holds
  // the page record AND the snapshot, and neither the thread nor the bot can
  // see past its own quote. Without it a bot answering the third mark in a
  // sentence rewrites the whole sentence, because the whole sentence is the
  // only thing it was ever shown (store.nearbyMarksBlock).
  //
  // PDFs only, like the strike offer: an /StrikeOut is what makes a neighbour a
  // decision rather than a conversation, and only a PDF carries one. The
  // snapshot is read per turn (one file, once) and only the thread's own page
  // of it is measured in.
  const nearbyContext = (thread && store.kindOf(page) === 'pdf')
    ? store.nearbyMarksBlock(page, thread,
      store.snapshotPageText(store.readSnapshot(store.pageKey(page.url)), thread.page))
    : '';
  // ── a link the reader pasted that the BOTS cannot reach ───────────────
  // The bots run in a sandbox with a per-host allow-list (core/cli_adapters.py).
  // A reader who pastes a link into a comment has no idea of that, and until
  // now what came back was an instruction to run `/allow-host` — a council
  // slash command that does not exist in this drawer, so the advice was a dead
  // end and the link went unread.
  //
  // So the companion fetches it instead. It runs on the reader's own machine
  // at the reader's own request, writes the digest the same way `/lasso` does,
  // and the turn carries the PATH plus one line saying what happened. Nothing
  // is granted, nothing is recorded on the page, and a host the reader HAS
  // granted is left alone — the bots reach those themselves.
  //
  // Never fatal: a fetch that fails costs this turn its links and nothing else.
  let webContext = '';
  try {
    const w = await lasso.webForTurn(text, { notPage: store.pageKey(page.url) });
    if (w.note) webContext = `${w.note}\n${w.block}`;
  } catch { webContext = ''; }
  // A project's child is ONE child (its write lock), shared by every page of
  // that project. chat.mjs calls any warm-but-taken child 'busy'; here only we
  // know whether the floor is this page's own or another page's in the project.
  const ownAhead = typeof c.controlFor !== 'function' && c.busyFor ? c.busyFor(page.url) : true;
  const submitted = c.submit({
    url: page.url, target, text, title: page.title,
    // no tag on an artifact's page chat: the envelope gets the @all prefix the
    // reader did not have to type (chat.mjs routeOf)
    ...(untaggedAll ? { untaggedAll: true } : {}),
    // on a shared page the bots are answering a room, not one reader: name
    // whoever is asking, unless it is the owner (whose annotator never did)
    asker: me.owner ? '' : me.handle,
    quote: thread ? thread.quote : '',
    // a comment on a paged document (a PDF) already knows its page — the
    // thread stores it — so the envelope can say where the reader is standing
    pageNumber: (thread && thread.page) || 0,
    // …and whether that highlight is a strikethrough — the reader's red line
    // through the passage, a suggested deletion. Context for the turn, never
    // a request (chat.mjs `struck`). Absent on every ordinary highlight, so
    // an article's turn is byte-for-byte the one it always was.
    mark: store.markOf(thread) === 'strike' ? 'strike' : '',
    history: priorMsgs(page, target),
    ...(filedContext ? { filedContext } : {}),
    ...(suggestContext ? { suggestContext } : {}),
    ...(blogContext ? { blogContext } : {}),
    // which Blygger post this page is, when it is one (blyg.mjs)
    ...(blygContext ? { blygContext } : {}),
    ...(strikeContext ? { strikeContext } : {}),
    ...(questionContext ? { questionContext } : {}),
    ...(nearbyContext ? { nearbyContext } : {}),
    ...(webContext ? { webContext } : {}),
    ...extras,
  });
  const { position } = submitted;
  let { wait, wait_detail } = submitted;
  if (wait === 'busy' && !ownAhead) { wait = 'project_busy'; wait_detail = null; }
  // `wait` is what the drawer says while it waits: bridge_starting (the agents
  // are being woken), busy (this page's own earlier turn still has the floor —
  // a page is one conversation, serial by design; `wait_detail` names which
  // bots and which thread), pool_busy (every child is busy and the cap is
  // reached; `wait_detail` = {running, cap}) or project_busy (another page of
  // the same council project has its one child). Absent = the turn is already
  // running and turn-start is about to say so.
  return { queued: true, position, ...(wait ? { wait } : {}), ...(wait && wait_detail ? { wait_detail } : {}) };
}

// A .docx may ride along with any mention (the reader is annotating a doc and
// wants the bots to see what everyone else already said in its margins). It is
// read for this turn only: the digest goes in the envelope and nowhere else.
// Returns null when the request has already been refused.
function docxDigestOf(res, data, text, route = '') {
  if (!data.docx_b64) return '';
  const buf = Buffer.from(String(data.docx_b64), 'base64');
  if (buf.length > DOCX_MAX) { fail(res, 413, 'document too large — 8MB max'); return null; }
  // a message that summons nobody has nobody to hand the margins to — and a
  // sticky-addressed message summons somebody without saying so in its words
  return (hasMention(text) || route) ? commentsDigest(buf) : '';
}
const contextExtras = (data, docxDigest) => ({
  articleText: data.article_text,
  articleChanged: !!data.article_changed,
  docxDigest,
});

// --- the double-click guard ---------------------------------------------
// A send over a tunnel can take a second, the button gives no receipt, and
// hands are fast: the same comment arrives twice. The second copy is not a
// second thought — same author, same words, same thread, seconds apart — so it
// is swallowed and the first message is echoed back. Crucially it also queues
// NO second bot turn: the expensive half of a double-click is the agent run.
// Memory only: a repeat after a restart is a repeat the reader meant.
const DEDUPE_MS = 10000;
const recentSends = new Map();
function dedupeCheck(parts) {
  const key = parts.map(p => String(p ?? '')).join('\0');
  const now = Date.now();
  for (const [k, v] of recentSends) if (now - v.at > DEDUPE_MS) recentSends.delete(k);
  const hit = recentSends.get(key);
  return {
    hit: hit ? hit.value : null,
    remember(value) { recentSends.set(key, { at: now, value }); },
  };
}

// --- HTTP helpers -------------------------------------------------------
// The councils the reader has said yes to, the one they used last at the
// front. "Used" is filing a page or starting a project — the two acts that
// pick a council on purpose — and it is remembered in the plugin's own config
// (`last_council_root`), never in the council.
function confirmedRoots() {
  const last = String(store.readConfig().last_council_root || '');
  const rows = workspace.knownCouncilRoots().filter(r => workspace.rootState(r) === 'yes');
  return rows.sort((a, b) => (b === last ? 1 : 0) - (a === last ? 1 : 0));
}
const rememberRoot = root => {
  const r = workspace.realish(String(root || ''));
  if (r && store.readConfig().last_council_root !== r) store.saveConfig({ last_council_root: r });
};

// An answer to a guest (anyone but the owner) carries no TK gap: not its fill, its instruction, or pasted words (tkgaps.forGuest).
// The handler marks the guest's response once, at the top; every JSON answer below goes through `ok` or `sendJson`.
const guestReplies = new WeakSet();
const asSeenBy = (res, obj) => (guestReplies.has(res) ? forGuest(obj) : obj);
const sendJson = (res, obj, status = 200) => res.writeHead(status, JSON_HEAD).end(JSON.stringify(asSeenBy(res, obj)));
const ok = (res, obj) => res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, ...asSeenBy(res, obj) }));
const fail = (res, code, error) => res.writeHead(code, JSON_HEAD).end(JSON.stringify({ ok: false, error }));
// /edit, /tick and /delete address a message by timestamp, and a timestamp is
// not an identity: whole milliseconds, and a bot's tools summary and its answer
// always share one. So those bodies may carry `author` and `kind` beside the
// `ts` (see store.resolveMsg), and where a client sends no author the endpoints
// that only ever touch your own message fall back to yours.
const pick = (data, fallbackAuthor = null) => ({
  ts: data.ts,
  author: data.author != null && data.author !== '' ? data.author : fallbackAuthor,
  kind: data.kind,
});
// The reading room posts plain HTML forms to the same endpoints the drawer
// calls with JSON. One write path, two encodings: `_form` marks which, so the
// answer can be a redirect back to the page instead of a wall of JSON.
const isForm = req => /^application\/x-www-form-urlencoded/i.test(req.headers['content-type'] || '');
// The routes the reading room's plain HTML forms post to (views.mjs, plus
// /auth in hosted.mjs, which reads its own body) — the only ones a form
// encoding is accepted on. Everywhere else the body is JSON or nothing: a page
// on another website can send a form or text/plain without asking first, but
// it cannot send application/json to another origin without a preflight.
const FORM_ROUTES = new Set(['/following/read-here', '/reply', '/edit', '/rename-page', '/tag-page', '/resolve', '/addressed',
  '/quiz-keep', '/quiz-answer', '/quiz-flag', '/quiz-delete']);
const isJsonType = ct => !ct || /^application\/(?:[\w.+-]*\+)?json\b/i.test(ct);
function readBody(req, res, fn, maxBytes = BODY_MAX) {
  const chunks = [];
  let size = 0;
  let over = false;
  const form = isForm(req);
  const route = String(req.url || '').split('?')[0];
  if (form ? !FORM_ROUTES.has(route) : !isJsonType(String(req.headers['content-type'] || ''))) {
    req.resume();
    return fail(res, 415, 'send the body as JSON (content-type: application/json)');
  }
  req.on('data', c => {
    if (over) return;
    // Buffers, decoded once at the end: decoding each chunk on its own split
    // any character that straddled two chunks into replacement marks
    chunks.push(c);
    size += c.length;
    // answer before hanging up: a dropped socket reads as "the companion is
    // down" in the extension, which is the wrong thing to tell the user
    if (size > maxBytes) { over = true; fail(res, 413, 'request too large'); req.destroy(); }
  });
  req.on('end', () => {
    if (over) return;
    const body = Buffer.concat(chunks).toString('utf8');
    let data;
    if (form) {
      data = Object.fromEntries(new URLSearchParams(body));
      data._form = true;
    } else {
      try { data = JSON.parse(body || '{}'); } catch { return fail(res, 400, 'bad json'); }
    }
    // A guest cannot name a page the Hub made (hubread.mjs visibilityOf): it answers as if there were none, for every route
    // ...and an address is a string: the routes read it as one (String(), readPage), so a list or an object under a name that
    // carries a page is refused here rather than read two ways
    const badField = data && typeof data === 'object' ? PAGE_FIELDS.find(k => k in data && !fieldOk(k, data[k])) : null;
    if (badField) return fail(res, 400, `${badField} must be a string`);
    if (data && typeof data === 'object' && !hosted.isOwner(req) && namesOwnerOnlyPage(Object.values(data))) return fail(res, 404, 'unknown page');
    // A write path that refuses (fsjson.UnreadableJsonError: a record on disk
    // that is not readable JSON, which nothing may overwrite) throws; the
    // reader is told which file and why, and the companion stays up. Anything
    // else thrown is answered the same way rather than taking the process down.
    const answer = e => {
      if (e && e.code !== 'EUNREADABLEJSON') console.error('plugin: request failed:', e);
      if (!res.headersSent) fail(res, e && e.code === 'EUNREADABLEJSON' ? 409 : 500, String((e && e.message) || e));
    };
    try {
      const r = fn(data);
      if (r && typeof r.catch === 'function') r.catch(answer);
    } catch (e) { answer(e); }
  });
}
// a form post lands back on the page it came from, with any refusal to show
const backTo = (data, page, hash, notice) => {
  const to = String(data.redirect || '');
  const base = /^\/p\/[0-9a-f]{40}$/.test(to) ? to : `/p/${store.pageKey(page.url)}`;
  return base + (notice ? `?notice=${encodeURIComponent(notice)}` : '') + (hash ? `#${hash}` : '');
};
const seeOther = (res, location) => res.writeHead(303, { location, 'cache-control': 'no-store' }).end();
// ONE parser for the query of every request (URLSearchParams: names and values decoded the one way): the address a request names is the
// one `url` it carries, and a request that carries `url` more than once is refused before it is routed (see handler). A malformed
// escape is not a throw (URLSearchParams keeps it as written) and names no page.
const queryOf = reqUrl => new URLSearchParams(String(reqUrl || '').split('?')[1] || '');
const queryUrl = reqUrl => queryOf(reqUrl).get('url') || '';
// Does any of these values name a page only the owner may see (hubread.mjs visibilityOf)? A value may be an address or a page key, under
// ANY parameter name: a guest cannot name an owner-only page by `url`, `key`, `page`, `page_url` or anything else.
const PAGE_FIELDS = Object.freeze(['url', 'key', 'page', 'page_url', 'page_key']);
// `page` is also a PDF's page NUMBER on a comment, so a plain number is fine there; everywhere else, and for anything else, a string
const fieldOk = (k, v) => typeof v === 'string' || (k === 'page' && typeof v === 'number' && Number.isFinite(v));
const NAMES_DEPTH = 6;
function namesOwnerOnlyPage(values, depth = 0) {
  for (const v of values) {
    if (v && typeof v === 'object') {
      if (depth < NAMES_DEPTH && namesOwnerOnlyPage(Array.isArray(v) ? v : Object.values(v), depth + 1)) return true;
      continue;
    }
    if (typeof v !== 'string' || !v || v.length > 2100) continue;
    let pg = null;
    try { pg = /^[0-9a-f]{40}$/.test(v) ? store.readPageByKey(v) : store.readPage(v); } catch { pg = null; }
    if (pg && !mayRead(pg, false)) return true;
  }
  return false;
}
// every mutation route needs "the page, or a 404" — except the ones that may
// legitimately create it
// The page index as THIS request may see it: a guest's leaves out the pages the Hub made
function visibleIndex(req) {
  const idx = store.readIndex();
  if (hosted.isOwner(req)) return idx;
  return Object.fromEntries(Object.entries(idx).filter(([, e]) => !e.owner_only));
}
export function pageOf(req, res, data) {
  if (!data.url) { fail(res, 400, 'url required'); return null; }
  const page = store.readPage(data.url) || ensureLibrary(data.url);
  // the page FOUND is what is authorised, whatever shape the address had: an owner-only page answers a guest as a missing one does
  if (!page || !mayRead(page, hosted.isOwner(req))) { fail(res, 404, 'unknown page'); return null; }
  return page;
}

// ---- is this page a Blygger post? (blyg.mjs) --------------------------------
// One checker for the whole companion, so a page is asked about once however
// many routes want to know. Whoever asks first starts the check; when the
// answer lands it is written onto the page record (if there is one by then),
// with the stamps it is the answer to filled in (blyg.applyAnswer), and the
// drawer hears a page broadcast. `hints` are the page's own two <link>s, as
// the extension read them; an older extension sends none and the companion
// reads the page itself.
const blygChecker = blygMod.createChecker();
// Following (following.mjs): the reader's private list of blygs, kept in the
// profile's data folder beside the pages. Its timer starts with the server.
// The token file for the owner's mentions inbox may not live in the repository or the companion's own data
// folders (which are the places that get shared, synced or committed).
const FOLLOWING_TOKEN_FORBIDDEN = [path.resolve(PLUGIN, '..', '..'), store.ROOT, store.BASE_DIR, store.DIR];
const following = followingMod.createFollowing({
  file: path.join(store.DIR, 'following.json'),
  getSettings: () => followingMod.followingSettingsOf(store.readConfig()).settings,
  mayFetch: () => blygChecksOn(),
  tokenForbidden: FOLLOWING_TOKEN_FORBIDDEN,
});
const blygPersisted = new WeakSet();
// how long a new highlight or message may wait for the page's FIRST answer
// before it is written stamped 'checking' (and filled in when the answer lands)
const BLYG_RECORD_WAIT_MS = Number(process.env.PLUGIN_BLYG_RECORD_WAIT_MS) || 4000;
// …and how long the drawer's question and an export may wait
const BLYG_ASK_WAIT_MS = 25000;
// Whether pages are asked about at all: the reader's setting, `blyg_checks`
// in config.json, one of BLYG_CHECK_SETTINGS ('on', the default, or 'off').
// PLUGIN_BLYG_CHECKS=off overrides it (the test harness sets that, so a suite
// about something else never reaches the real web).
const BLYG_CHECK_SETTINGS = Object.freeze(['on', 'off']);
const blygChecksOn = () => process.env.PLUGIN_BLYG_CHECKS !== 'off'
  && (BLYG_CHECK_SETTINGS.includes(store.readConfig().blyg_checks) ? store.readConfig().blyg_checks : 'on') === 'on';
const blygSkips = url => !url || store.isLibrary(url) || !/^https?:\/\//i.test(String(url)) || !blygChecksOn();
// ONLY THE OWNER'S REQUESTS EVER START A CHECK. A check makes the companion
// fetch from the web on a URL the request names; over the tunnel a guest
// could otherwise point it anywhere. A guest's highlight or message is simply
// not stamped (unknown), and a guest's /page starts nothing. Every route that
// can start a check passes its `req` through here.
const blygMay = req => hosted.isOwner(req);
// `verify` asks the post's own site even when the Following list holds the page
// (the export does: it needs the post's words to check a passage against).
function hubAnswerFor(url) {
  const page = store.readPage(url);
  if (!page || !page.hub || !page.blyg || page.blyg.status !== 'blyg' || page.blyg.source !== 'item-document') return null;
  return { status: 'blyg', source: 'item-document', site: page.blyg.site, item: page.blyg.item, html: '',
    text: blygMod.textContent(store.readSnapshot(store.pageKey(url))) };
}
function blygAsk(url, hints, { verify = false } = {}) {
  const known = store.readPage(url);
  // A page the reader FOLLOWS is identified from what the list holds (origin, id,
  // version), so detection is skipped; unless the page's own links disagree
  // with the list, in which case the list's word is not used and the check runs.
  const listed = verify ? null : following.identityFor(url, blygMod.cleanHints(hints));
  // A request that sends NO hints at all (the Hub's own article view; an extension always sends some) about a page the Hub
  // holds is answered by the record: its identity came from the item document (source 'item-document'), not from a page.
  const held = verify || hints !== undefined ? null : hubAnswerFor(url);
  const p = held ? Promise.resolve(held) : listed && listed.result ? Promise.resolve(listed.result)
    : blygChecker.check(url, blygMod.cleanHints(hints), { kind: known ? known.kind : '' });
  p.then(result => {
    if (blygPersisted.has(result)) return;
    blygPersisted.add(result);
    const page = store.readPage(url);
    if (page && blygMod.applyAnswer(page, result)) {
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
    }
  }).catch(e => console.warn(`[blyg] ${e.message}`));
  return p;
}
// The answer for a record about to be written, waiting at most `ms`; null if
// it is not in yet (the record is then stamped 'checking'), undefined when
// this page is never asked about (the library, a file).
async function blygFor(req, url, hints, ms = BLYG_RECORD_WAIT_MS, opts = {}) {
  if (!blygMay(req) || blygSkips(url)) return undefined;
  return blygMod.settleWithin(blygAsk(url, hints, opts), ms);
}
// Two halves around the write of a new record, both synchronous so they run in
// the same tick as the save that follows: the answer goes onto the page
// BEFORE the record joins it (or the page's first answer would take the new
// record for one made before Discuss knew about Blygger), and the new record
// (a thread, or a page-chat message of the reader's) is stamped after.
function blygOnto(page, answer) {
  if (page && answer) blygMod.applyAnswer(page, answer);
}
// A message the OWNER typed in this companion says so, written here from the
// authenticated request and from nothing the request says about itself
// (tkgaps.ownerTyped: only such a message may hold a TK gap an agent fills).
// Anything imported or mirrored (an `origin`), a guest's and a bot's never
// carry it; an edit by anyone but the owner takes it away.
function markTyped(req, msg) {
  if (!msg) return;
  if (hosted.isOwner(req) && !msg.origin) { msg.provenance = OWNER_TYPED; msg.channel = channelOf(req); }
  else { delete msg.provenance; delete msg.channel; }
}
// the door a request came through (tkgaps MSG_CHANNELS), from its Origin as the origin rule judged it
function channelOf(req) {
  const raw = String(req.headers.origin || '').trim().toLowerCase();
  if (!raw || originOf(req) !== 'trusted') return 'api';
  return raw.startsWith('chrome-extension://') ? 'drawer' : 'reading-room';
}
// ---- gaps the owner asks an agent to write, at send ----------------------
// A message the owner typed is read for gaps (`/tk …`, tkgrammar.js) when it
// is written; each gap is stored pending on the message and asked for at
// once, one at a time per message, in a fresh tool-less one-shot (askGap);
// each answer lands in place, and the drawer hears a page broadcast. Nothing
// here waits for an answer: the message is saved and answered first. At most
// GAP_LIMITS.perPageHour fills per page in an hour.
const gapSpend = new Map(); // page url → timestamps of fills asked in the last hour
function gapBudget(url) {
  const now = Date.now();
  const list = (gapSpend.get(url) || []).filter(t => now - t < 3600 * 1000);
  gapSpend.set(url, list);
  return { left: GAP_LIMITS.perPageHour - list.length, spend: () => list.push(now) };
}
// what is stored on a message, from its text (an edit keeps unchanged fills)
function attachGaps(req, msg) {
  if (!msg || !ownerTyped(msg)) { if (msg) delete msg.gaps; return []; }
  const { gaps, fresh } = buildGaps(msg.text, msg.gaps, { modelOf: agent => agentSetting(agent).model, channel: msg.channel });
  if (gaps.length) msg.gaps = gaps; else delete msg.gaps;
  return fresh;
}
const findMsg = (page, target, ts) => {
  const msgs = store.msgsOf(page, target || store.PAGE_CHAT);
  return msgs ? msgs.find(m => m && m.ts === ts && ownerTyped(m)) : null;
};
// THE FILLS UNDER WAY, by page, message and gap (from startGaps until that gap's answer is written): a gap `pending` that is not here
// is not being written by anyone (the companion restarted mid-fill), and the hub link fails it "interrupted" (settleStale).
// EACH FILL HOLDS ITS OWN TOKEN under a key, and takes out only its own: a redo of a passage started while an earlier fill of the same
// message is still writing another passage puts its own token there, and the earlier fill's end leaves it standing.
const liveFills = new Map(); // key → Set of fill tokens
const fillKey = (url, target, ts, id) => JSON.stringify([store.normUrl(url), target || '', String(ts), id]);
const fillHold = (key, token) => { const set = liveFills.get(key) || new Set(); set.add(token); liveFills.set(key, set); };
const fillDrop = (key, token) => { const set = liveFills.get(key); if (!set) return; set.delete(token); if (!set.size) liveFills.delete(key); };
const fillLive = key => !!(liveFills.get(key) && liveFills.get(key).size);
async function fillGapsOf(url, target, ts, ids, token) {
  try { await fillEach(url, target, ts, ids, token); } finally { for (const id of ids) fillDrop(fillKey(url, target, ts, id), token); }
}
async function fillEach(url, target, ts, ids, token) {
  for (const id of ids) {
    const page = store.readPage(url);
    const msg = page && findMsg(page, target, ts);
    const gap = msg && (msg.gaps || []).find(g => g.id === id);
    if (!gap || gap.mode !== 'pending') continue;
    // the agent the owner named (`/tk-claude`, `/tk-codex`; plain `/tk` is Claude), recorded on the gap with the model it ran as
    const agent = gap.agent === 'codex' ? 'codex' : 'claude';
    const budget = gapBudget(url);
    let r;
    let fig = null;
    let figWord = '';   // (the word of the instruction that reads as asking for a figure, tk-figures.mjs asksForFigure; '' when none)
    if (budget.left <= 0) r = { mode: 'failed', reason: `the hourly limit of ${GAP_LIMITS.perPageHour} agent passages for this page is reached; try again later` };
    else {
      budget.spend();
      const thread = target && target !== store.PAGE_CHAT ? store.findThread(page, target) : null;
      const item = page.blyg && page.blyg.status === 'blyg' ? page.blyg.item : null;
      // WHAT THE PASSAGE'S AGENT MAY USE: one choice, from the settings, the agent and WHO WROTE THIS INSTRUCTION (the gap's `from`,
      // set when the instruction was born: never the message's last save; none → the web only) (tk-read.mjs)
      const read = validateTkRead(store.readConfig());
      // FIGURES (tk-figures.mjs): an owner-typed line of a door in FIGURE_CHANNELS (never `api`: a tool's line) whose instruction ASKS FOR a plot or
      // figure (asksForFigure: one test, for both agents) may make one, but only
      // where "Where my blyg lives" is valid, in the three folders of THAT SITE CHECKOUT, under the one name this conversation keeps
      figWord = FIGURE_CHANNELS.includes(gap.from) && gap.from !== 'api' ? asksForFigure(gap.instruction) : '';
      fig = figWord ? figuresGrantFor(page, target, (page.custom_title || page.title) || '') : null;
      // MAY IT RUN CODE (tk-exec.mjs): the owner's own door, the owner-typed line, and the plots interpreter set in config.json (plots_python) or the
      // environment; one function says (execModeFor), and the run then has the extensions a run makes
      if (fig) { const ex = execFor({ channel: gap.from, agent, config: store.readConfig() }); if (ex.mode === 'approved-run') fig = { ...fig, grant: { ...grantForRun(fig.grant), exec: ex.run } }; }
      const caps = tkCapsFor({ read, agent, channel: gap.from, figures: !!fig });
      // (a notes run fetches only from the hosts named in THIS INSTRUCTION's own words, tk-read.mjs ownerHosts: never the rest of the
      // message, which on a Hub-filed thread the key holder wrote, even once the owner has reworded the instruction)
      // THE OWNER'S PUBLISHED POSTS it may link to (tk-links.mjs): the site's own catalogue command, when "Where my blyg lives" names
      // one; no setting or any failure is no catalogue, and the passage runs as it always did
      // (the setting is checked whole, as before every publish step, only when it names the command at all)
      const site = store.readConfig().blyg_home;
      const catalogue = site && site.commands && site.commands.link_targets
        ? await loadCatalogue({ home: validateHome(site), envFor: pass => minimalEnv(pass) }) : null;
      r = await askForGap({ gap, msgText: msg.text, quote: thread ? thread.quote : '', page, agent, caps, roots: capsParts(caps).notes ? read.roots : [],
        fetchHosts: capsParts(caps).notes ? ownerHosts(gap.instruction) : [], catalogue, ...(fig ? { figures: fig.grant } : {}),
        post: item ? { id: item.id, version: item.version, origin: item.origin } : null,
        ask: (prompt, o) => askGap(page, prompt, o) });
      // (a plot asked of a Codex that cannot make one here: the owner is told what the instruction read as, not only what the install lacks)
      if (r.mode === 'failed' && r.reason === CODEX_FIGURES_OFF_SAY && figWord) r = { ...r, reason: figureRefusalSay(figWord) };
    }
    // the record may have moved on meanwhile: write onto the latest, if the
    // gap is still the one that was asked for
    const latest = store.readPage(url);
    const m2 = latest && findMsg(latest, target, ts);
    const g2 = m2 && (m2.gaps || []).find(g => g.id === id);
    fillDrop(fillKey(url, target, ts, id), token);
    if (!g2 || g2.mode !== 'pending' || g2.instruction !== gap.instruction) continue;
    if (r.mode === 'filled-by-agent') {
      gapMove(g2, 'filled-by-agent', { text: r.text, agent, model: r.model || '', at: r.at, used: r.used || '', sources: r.sources || null, links: r.links || null, figures: r.figures || null });
      // (the folder name this conversation uses, kept once a plot is made, so the next plot and the note use the same one)
      if (fig && r.figures && r.figures.length) latest.figures_names = { ...(latest.figures_names || {}), [target || store.PAGE_CHAT]: fig.name };
    }
    else gapMove(g2, 'failed', { reason: r.reason });
    store.savePage(latest);
    broadcast({ type: 'page', url: latest.url });
  }
}
// THE THREE FIGURE FOLDERS for a conversation of `page` (tk-figures.mjs essayNameFor: the name kept on the page record, else made from
// the title), in the site's checkout when its setting is valid; null when there is no site, and the gap is then text only as it was
function figuresGrantFor(page, target, title) {
  const home = validateHome(store.readConfig().blyg_home);
  const root = home.ok && home.settings && home.settings.top;
  if (!root) return null;
  const names = page.figures_names && typeof page.figures_names === 'object' ? page.figures_names : {};
  // A SAVED BOOK OR PAPER (the Hub Library, the extension's drawer on it): the name of that document's RUNNING NOTE (library-notes.mjs slugFor), so the files sit
  // beside the note that will show them, whichever comment makes them; any other conversation keeps the name made from its title
  const libraryName = ['book', 'pdf'].includes(store.kindOf(page)) ? hubLibraryNotes.slugFor(store.pageKey(page.url), { also: n => figureNameTaken(root, n) }) : '';
  const name = libraryName || essayNameFor({ stored: names[target || store.PAGE_CHAT], title, taken: n => figureNameTaken(root, n) });
  const g = checkGrant({ name, dirs: figureDirs(root, name) });
  return g.ok ? { grant: g.grant, name } : null;
}
// after a write: ask for what is pending (not awaited)
function startGaps(page, target, msg, ids) {
  if (!ids || !ids.length || !msg) return;
  const token = Symbol('fill');
  for (const id of ids) fillHold(fillKey(page.url, target, msg.ts, id), token);
  return fillGapsOf(page.url, target, msg.ts, ids, token).catch(e => console.warn(`[gaps] ${e.message}`));
}
// the export's footbar line: how many gaps are written, and how many not
function gapCounts(page) {
  let filled = 0, unfilled = 0;
  const each = m => { for (const g of (m && m.gaps) || []) {
    if (g.mode === 'removed') continue;
    if (['filled-by-agent', 'edited-by-reader', 'adopted-by-reader'].includes(g.mode)) filled++; else unfilled++;
  } };
  for (const t of page.threads || []) (t.msgs || []).forEach(each);
  (page.page_chat || []).forEach(each);
  return filled || unfilled ? { gaps: { filled, unfilled } } : {};
}

// ---- a verified binding (POST /blyg/bind, and the hub link) --------------------------------------------------------------------
// The claim (a page, one to three post ids, an origin, the passage) is checked by blyg.verifyShown; EXACTLY ONE post must hold the
// passage. Then the post's own page record is made or found at the ITEM's page address (never the claim's), with the verified answer.
// → { verdict: 'verified', url, origin, id, version, text, answer } | { verdict: 'unverified', code, reason } (`code`: hub-link HUB_LINK_SAY;
// `answer` is the verified checker answer, kept on the server: /blyg/bind answers only url, origin, id and version).
async function bindVerified(data) {
  const no = (reason, code = 'not-verified') => ({ verdict: 'unverified', code, reason });
  if (!blygChecksOn()) return no('checks are off', 'checks-off');
  // the post ids the claim names: one (the post's own link), or up to three when the markup could not say which (then EXACTLY
  // ONE must verify: a passage that is text of two of them belongs to neither, as far as anyone can tell)
  const ids = (Array.isArray(data.ids) ? data.ids : [data.id]).map(String).filter(Boolean);
  if (!ids.length || ids.length > 3 || new Set(ids).size !== ids.length) return no('one to three post ids');
  const source = data.source === undefined ? 'feed' : String(data.source);
  const tried = await Promise.all(ids.map(id => blygMod.verifyShown({ pageUrl: String(data.page_url || ''), id, quote: String(data.quote || ''),
    origin: String(data.origin || ''), hints: data.hints, source })));
  const good = tried.filter(v => v.verdict === 'verified');
  if (good.length !== 1) return no(good.length ? 'the passage is text of more than one of those posts' : tried[0].reason);
  const r = good[0].result;
  const at = r.item.page;
  const there = store.readPage(at);
  if (there && there.blyg && there.blyg.status === 'blyg' && there.blyg.item && (there.blyg.item.origin !== r.item.origin || there.blyg.item.id !== r.item.id)) {
    return no('a page already recorded at that address is another post', 'other-post');
  }
  if (there && !mayRead(there, true)) return no('that page is not this companion\'s to write', 'not-writable');
  const page = store.upsertPage({ url: at, title: there ? '' : (r.title || `A post on ${r.site.title || new URL(at).host}`) });
  if (!store.hasSnapshot(store.pageKey(page.url))) {
    const { html } = sanitizeArticle(r.html);
    if (html.trim()) store.saveSnapshot(page.url, html);
  }
  blygMod.applyAnswer(page, r);
  store.savePage(page);
  blygChecker.remember(page.url, r);
  broadcast({ type: 'page', url: page.url });
  return { verdict: 'verified', url: page.url, origin: r.item.origin, id: r.item.id, version: r.item.version, text: r.text, answer: r };
}

// ---- the hub link (hub-link.mjs; SPEC "The hub link") ---------------------------------------------------------------------------
// The owner's hosted Hub, server to server, signed with the key made by `botference hub-link pair`. Its OWN principal: it is never
// the owner, never passes the sign-in gate, and reaches only what these few lines give it: a verified binding, one thread written as
// the owner typed it on channel 'hub-link' (so its /tk gaps are asked), a press by 'hub-link', a cancel, and the queue's view.
// The quote kept is the passage as the VERIFIED text has it, with the text around it as the anchor (never the Hub's).
// (`answer`: the verified blyg answer, for a post; for a clipping none, and `text` is the clipping's plain text with `passage` already in
// the clipping's form)
function hubLinkFileReply({ url, quote, comment, answer = null, text: given = '', passage: givenPassage = '', compose = false }) {
  const page = store.readPage(url);
  if (!page || !mayRead(page, true)) return { code: 'not-writable' };
  // A STAND-ALONE POST (hub-link.mjs HUB_LINK_TARGETS 'compose'): a thread with no quote and no anchor on the one synthetic page
  if (compose) {
    const thread = store.addThread(page, { quote: '', prefix: '', suffix: '', text: comment, author: store.readConfig().author || 'owner' });
    thread.via = 'hub-link';
    const msg = thread.msgs[0];
    msg.provenance = OWNER_TYPED; msg.channel = 'hub-link';
    const fresh = attachGaps(null, msg);
    store.savePage(page);
    broadcast({ type: 'page', url: page.url });
    startGaps(page, thread.id, msg, fresh);
    noteDecisions(page);
    return { url: page.url, thread_id: thread.id, ts: msg.ts };
  }
  const text = answer ? String(answer.text || '') : String(given).replace(/\n\n/g, '\n');
  const passage = givenPassage || blygMod.passageOf(quote);
  const at = text.indexOf(passage);
  if (!passage || at < 0) return { code: 'not-verified' };
  const thread = store.addThread(page, { quote: passage, prefix: text.slice(Math.max(0, at - 32), at), suffix: text.slice(at + passage.length, at + passage.length + 32),
    text: comment, author: store.readConfig().author || 'owner' });
  thread.via = 'hub-link';
  if (answer) blygMark(thread, answer, passage);
  const msg = thread.msgs[0];
  msg.provenance = OWNER_TYPED; msg.channel = 'hub-link';
  const fresh = attachGaps(null, msg);
  store.savePage(page);
  broadcast({ type: 'page', url: page.url });
  startGaps(page, thread.id, msg, fresh);
  noteDecisions(page);
  return { url: page.url, thread_id: thread.id, ts: msg.ts };
}
// A COMMENT ON A SAVED BOOK OR PAPER (hub-library.mjs bind): the thread the extension's own POST /thread would have made for the same
// selection: the same record, the same anchor fields (`quote`, `prefix`, `suffix`, and `page` for a PDF or `section`, `chapter_no`,
// `chapter_href`, `ordinal`, `occurrences` for a book: store.addThread), its first message the owner's, typed on channel 'hub-link'
// (so its /tk gaps are asked exactly as for a reply), and, when its words address an agent (@claude, @codex), summoned as the
// extension's thread is (summon: the same queue, the same envelope with the library block).
function hubLinkFileLibrary({ url, anchor, comment, text = '', library = '', into = 'comment' }) {
  const page = store.readPage(url);
  if (!page || !mayRead(page, true)) return { code: 'not-writable' };
  const route = addressOf('new', comment, undefined, []);
  const thread = store.addThread(page, { ...anchor, text: comment, author: store.readConfig().author || 'owner', route });
  thread.via = 'hub-link';
  const msg = thread.msgs[0];
  msg.provenance = OWNER_TYPED; msg.channel = 'hub-link';
  const fresh = attachGaps(null, msg);
  store.savePage(page);
  broadcast({ type: 'page', url: page.url });
  const filled = startGaps(page, thread.id, msg, fresh);
  // ALSO the owner's running note on this document (library-notes.mjs), once any /tk passage is written; never the agents' replies. Only for
  // `notes` (a draft entry now): a `publish` comment is added when Publish is pressed (hub-link pressRecord → libraryNotes.release), after its preview
  if (into === 'notes' && library) Promise.resolve(filled).then(() => hubLibraryNotes.append(library, thread.id)).then(r => { if (r && r.ok === false) console.warn(`[hub-library] notes not added (${r.code}): ${String(r.say || '').slice(0, 160)}`); }).catch(e => console.warn(`[hub-library] notes: ${String((e && e.message) || e).slice(0, 120)}`));
  noteDecisions(page);
  summon(page, thread.id, comment, { articleText: String(text).slice(0, 20000), routeHint: route }, { owner: true, handle: store.readConfig().author || 'owner' })
    .catch(e => console.warn(`[hub-library] summon: ${String((e && e.message) || e).slice(0, 120)}`));
  return { url: page.url, thread_id: thread.id, ts: msg.ts };
}
// the owner's clippings setting, checked at each use (an invalid one reads as none)
const clippingSettings = () => { const v = validateClippings(store.readConfig().clippings); return v.ok ? v.settings : null; };
// (a publish of this page queued or running: its note may be mid-rewrite by our own run, which is not an outside change)
// (…or one that failed and holds the queue's pause: its run rewrote the note and nothing has recorded it yet, which is not an outside change either)
const hubLinkPageBusy = url => blygQueue.view().entries.some(x => (OPEN_QUEUE_STATES.includes(x.state) || (x.state === 'failed' && x.paused_by)) && store.normUrl(x.page_url) === store.normUrl(url));
// THE EARLIER POST, as the Hub is told it: the plugin's answer, or the new post being published right now (blyg-run earlierPublicOrPending)
const hubLinkEarlier = (page, threadId = '') => blygPublish.earlierPublicOrPending({ page, threadId, busy: hubLinkPageBusy(page.url) });
// "Published" (hub-posts.mjs): the notes folder of the "Where my blyg lives" setting, read at each request. `committedText` is what the checkout's
// HEAD has for a note: a note that differs from it has uncommitted work of the owner's and is never edited from the Hub.
const hubPostsHome = () => { const v = validateHome(store.readConfig().blyg_home); return v.ok ? v.settings : null; };
const hubPostsCommitted = S => rel => {
  try { return execFileSync('git', ['show', `HEAD:${rel}`], { cwd: S.top, encoding: 'utf8', maxBuffer: 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }); } catch { return null; }
};
const hubPosts = {
  list: ({ offset, limit }) => { const S = hubPostsHome(); return S ? listPosts({ top: S.top, folder: S.folder, offset, limit }) : null; },
  read: id => {
    const S = hubPostsHome();
    if (!S) return null;
    return readPost({ top: S.top, folder: S.folder, id, committedText: hubPostsCommitted(S) });
  },
  // the same note, for a change of only its prompts (a post with agent passages is the point)
  readPrompts: id => {
    const S = hubPostsHome();
    if (!S) return null;
    return readPostPrompts({ top: S.top, folder: S.folder, id, committedText: hubPostsCommitted(S) });
  },
};
// the owner's essays (clippings) as the Library sees them (one object, also read by the public shelf's pictures)
const hubClips = (() => {
    const get = id => { const s = clippingSettings(); return s ? findClipping(s, id) : null; };
    return {
      live: id => !!get(id),
      // an essay's own web address, for the public shelf only: the clipping's canonical source, and only when the owner confirmed it if secrets were taken out of it (clippingPublishable); else ''
      source: id => { const s = clippingSettings(), c = s ? findClipping(s, id) : null; return c && clippingPublishable(s, c) ? c.facts.source : ''; },
      // every listed essay, once (the Library's Essays): id, title, author
      all: () => { const s = clippingSettings(); if (!s) return []; const seen = new Set(), out = []; for (const col of listClippings(s).collections) for (const c of col.clippings) if (!seen.has(c.id)) { seen.add(c.id); out.push({ id: c.id, title: c.title, author: c.author }); } return out; },
      page: (id, n) => { const c = get(id); return c && Number.isInteger(n) && n >= 1 && n <= c.splitInfo.parts.length ? c.splitInfo.parts[n - 1].text : null; },
      // where a (part, offset) is in the whole plain text, which does not depend on how the essay is split; and where an older one is now
      whole: (id, n, off) => { const c = get(id); return c ? wholeOf(c.splitInfo, n, off) : null; },
      splitName: id => { const c = get(id); return c ? c.splitInfo.split : ''; },
      carry: (id, b) => { const c = get(id); return c ? carryPlace(c, b) : null; },
      // the page record for the essay's own address (the extension's record of the live page, and where a Hub reply is filed), for the comments shown beside its text; none until an address with a secret taken out is confirmed
      threadsOf: id => {
        const s = clippingSettings(), c = s ? findClipping(s, id) : null;
        if (!c) return null;
        if (!clippingPublishable(s, c)) return { address: 'unconfirmed' };
        const page = store.readPage(c.facts.source);
        return { address: 'confirmed', page: page && mayRead(page, true) ? page : null, parts: c.splitInfo.parts.map(p => ({ text: p.text, start: p.start })) };
      }
    };
})();
// the public shelf's pictures (library-cover.mjs): an EPUB's own cover from the books folder, a paper's saved first page, an essay's site favicon
const hubCovers = createCovers({ store, booksDir: () => { const c = store.readConfig() || {}; return typeof c.library_books_dir === 'string' && path.isAbsolute(c.library_books_dir) ? c.library_books_dir : path.join(os.homedir(), 'Reading-Library', 'Books'); },
  addressOf: id => hubClips.source(id) });
const hubLibrary = createLibrary({ store, covers: hubCovers, blocksOf: hubBlocksOf, noteSay: (key, id) => hubLibraryNotes.noteSay(key, id), sizes: keys => hubSpace.freeableFor(keys),
  // a clipping's pages (clippings.mjs), for bookmarks in the Hub's Reading view: live = still listed; page(id, n) = that page's plain text (as the `clipping` route's `text`)
  clips: hubClips });
const hubSpace = createLibrarySpace({ store, shelfOf: key => hubLibrary.shelfOf(key), kindOk: key => hubLibrary.has(key) });
// THE LIBRARY NOTE (library-note.mjs): the ONE writer of a book's notes. The command line (library-note-cli.mjs) is a client of POST /library-note below and never
// opens a store file; the Hub's edit uses this same object. The owner's name and the Hub's address are read when asked, as the Hub reader's own routes read them.
const libraryNote = createLibraryNote({ store, library: hubLibrary, author: () => String((store.readConfig() || {}).author || ''),
  hubOrigin: () => { try { const k = readLinkKey(secretsDir()); return k.gate === 'on' ? String(k.key.hub_origin || '') : ''; } catch { return ''; } } });
const hubLibraryNotes = createLibraryNotes({ store,
  // the note's publish rides the publish queue (blyg-queue pressLibrary), and its outcome is read from its queue entry
  press: ({ key, label }) => blygQueue.pressLibrary({ library: { key, label } }),
  entry: id => blygQueue.view().entries.find(e => e.id === id) || null });
const hubLink = createHubLink({
  posts: hubPosts,
  library: hubLibrary,
  // a plot an agent made, for the Hub's preview: read by the same function as GET /figure (tk-figure-serve.mjs)
  figures: rel => { const home = validateHome(store.readConfig().blyg_home); return readFigure(home.ok && home.settings && home.settings.top, rel); },
  libraryNotes: hubLibraryNotes,
  space: hubSpace,
  bindLibrary: ({ key, section, quote, start }) => {
    const b = hubLibrary.bind(key, { section, quote, start });
    return b.ok ? { verdict: 'verified', url: b.url, library: key, anchor: b.anchor, text: b.text }
      : { verdict: 'unverified', code: b.code === 'not-found' || b.code === 'no-such-section' ? 'not-in-section' : 'unknown-library' };
  },
  pressNote: ({ note }) => blygQueue.pressNote({ note }),
  // a waiting reply's prompts choice (the Hub's line under its agent passage)
  setEntryPrompts: ({ entry, prompts }) => blygQueue.setPrompts({ entry, prompts }),
  // the Hub's Publish for a comment on a book or paper chosen to be published: its words into the note, then the note's publish queued
  pressLibrary: ({ library, thread_id }) => hubLibraryNotes.release(library, thread_id),
  // speech for the Hub's reply box (hub-speech.mjs): contained ffmpeg and whisper-cli, jobs in memory only; off when a tool is missing
  speech: createSpeech({ log: line => console.log(`hub-link: ${line}`) }),
  // pictures for the Hub's reply box (hub-image.mjs): saved into the site's `image_folder` (blyg-home); off when the setting names none
  images: createImages({ settings: () => { const v = validateHome(store.readConfig().blyg_home); return v.ok ? v.settings : null; }, log: line => console.log(`hub-link: ${line}`),
    stateFile: path.join(store.DIR, 'hub-link-images.json'),
    // the text of every page record's threads (a saved Hub draft is one): a picture named only there is never cleaned up
    heldText: () => { let t = ''; const idx = store.readIndex(); for (const k of Object.keys(idx)) { const p = store.readPageByKey(k); if (p && Array.isArray(p.threads)) t += `${JSON.stringify(p.threads)}\n`; } return t; } }),
  keyDir: secretsDir(),
  liveGate: () => (cohereStatus().installed ? 'on' : 'off'),
  repliesFile: path.join(store.DIR, HUB_LINK_REPLIES_FILE),
  bind: ({ post, quote }) => bindVerified({ page_url: post.page, id: post.id, origin: post.origin, quote, source: 'hub' }),
  fileReply: ({ bound, quote, comment, into }) => (bound.library
    ? hubLinkFileLibrary({ url: bound.url, anchor: bound.anchor, comment, text: bound.text, library: bound.library, into })
    : bound.compose
    ? hubLinkFileReply({ url: bound.url, quote: '', comment, compose: true })
    : bound.clipping
      ? hubLinkFileReply({ url: bound.url, quote, comment, text: bound.text, passage: passageOfClipping(quote) })
      : hubLinkFileReply({ url: bound.url, quote, comment, answer: bound.answer })),
  // A STAND-ALONE POST: its thread goes on ONE fixed private page record, "posts written from the Hub", at a constant address under the
  // Hub's own origin (from the pairing); never fetched, and never a response, so no note names it (blyg-note: no quote, no stub, no sources)
  bindCompose: ({ origin }) => {
    const url = composeUrlOf(origin);
    const there = store.readPage(url);
    if (there && !mayRead(there, true)) return { verdict: 'unverified', code: 'not-writable' };
    const page = there || store.upsertPage({ url, title: HUB_COMPOSE_TITLE });
    page.export_response = 'not-a-response';
    page.stand_alone = true;
    store.savePage(page);
    broadcast({ type: 'page', url: page.url });
    return { verdict: 'verified', url: page.url, compose: true };
  },
  // THE OWNER'S CLIPPINGS (clippings.mjs): only the allow-listed files of the `clippings` setting, read at each request
  clippings: () => { const s = clippingSettings(); return s ? listClippings(s).collections : []; },
  clipping: id => { const s = clippingSettings(); const c = s && findClipping(s, id); return c ? { facts: c.facts, body: c.body, pages: c.pages, splitInfo: c.splitInfo } : null; },
  // A REPLY TO A CLIPPING: the quote is the clipping's own text; the thread goes on the page record of its SOURCE address (made as an
  // ordinary web page's would be, titled from the clipping, marked a response; the live page is never fetched here), and from there the
  // plugin's ordinary web-page path publishes it (blyg_stub_of {url, title}, the web quote, the page asked about mentions)
  bindClipping: ({ id, quote }) => {
    const s = clippingSettings();
    const c = s && findClipping(s, id);
    if (!c) return { verdict: 'unverified', code: 'unknown-clipping' };
    if (!passageInClipping(c.text, quote)) return { verdict: 'unverified', code: 'not-in-clipping' };
    const there = store.readPage(c.facts.source);
    if (there && !mayRead(there, true)) return { verdict: 'unverified', code: 'not-writable' };
    const page = there || store.upsertPage({ url: c.facts.source, title: c.facts.title });
    if (!page.export_response) page.export_response = 'response';
    store.savePage(page);
    broadcast({ type: 'page', url: page.url });
    return { verdict: 'verified', url: page.url, clipping: id, text: c.text };
  },
  // PASTE A LINK (clip.mjs): fetched through netguard, written into the clippings folder, added to the `paste_collection` collection
  clipper: createClipper({ settings: clippingSettings, rawSettings: () => store.readConfig().clippings, saveSettings: raw => store.saveConfig({ clippings: raw }),
    log: line => console.log(`hub-link: ${line}`) }),
  clippingPublishable: id => { const s = clippingSettings(); return clippingPublishable(s, s && findClipping(s, id)); },
  earlierForClipping: id => {
    const s = clippingSettings();
    const c = s && findClipping(s, id);
    if (!c) return null;
    const p = store.readPage(c.facts.source);
    const e = p ? hubLinkEarlier(p) : null;
    return e && e.post ? [e] : [];
  },
  // (`join: 'add'`, the post and its version: the plugin's own add-to-earlier path, exactly as the drawer's "Add to your earlier post")
  // (`prompts`: the post's prompts choice, when the Hub's reply box sends one: blyg-note.mjs PROMPT_MODES; absent keeps the default)
  // (`thread_ids`: drafts on one post published together as one new post: the scope chosen, the order given is the post's order)
  press: ({ url, thread_id, thread_ids = [], join = '', post = '', postVersion = '', prompts = '' }) => {
    const page = store.readPage(url);
    if (!page) return Promise.resolve({ ok: false, status: 404, error: 'gone' });
    const v = validateHome(store.readConfig().blyg_home);
    return blygQueue.press({ page, threadId: thread_id, scope: thread_ids.length ? 'chosen' : 'one', threadIds: thread_ids, shown: v.ok ? v.settings.confirm : '', by: 'hub-link', join, post: String(post), postVersion: String(postVersion), prompts: String(prompts || '') });
  },
  // what a reply can be added to: for a blyg post's page record (it must be that post's), and for one filed thread
  earlier: ({ page, origin, id }) => {
    const p = store.readPage(page);
    const item = p && p.blyg && p.blyg.status === 'blyg' ? p.blyg.item : null;
    if (!item || item.origin !== origin || item.id !== id) return [];
    const e = hubLinkEarlier(p);
    return e && e.post ? [e] : [];
  },
  earlierFor: ({ url, thread_id }) => {
    const p = store.readPage(url);
    return p ? hubLinkEarlier(p, thread_id) : null;
  },
  cancel: entry => blygQueue.cancel({ entry }),
  // a saved draft's passage asked again (as the drawer's refill), and a saved draft thrown away (as the drawer's delete of a thread)
  gapBudget: url => gapBudget(url).left,
  // (only the message the link filed: the record's ts, in a thread the link made)
  redoGap: ({ url, thread_id, ts, gap_id }) => {
    const page = store.readPage(url);
    const thread = page && store.findThread(page, thread_id);
    const msg = thread && thread.via === 'hub-link' ? (thread.msgs || []).find(m => m && m.ts === ts) : null;
    const gap = msg && ownerTyped(msg) && (msg.gaps || []).find(g => g.id === gap_id);
    if (!gap || !canGapMove(gap, 'pending')) return { ok: false };
    gapMove(gap, 'pending');
    store.savePage(page);
    broadcast({ type: 'page', url: page.url });
    startGaps(page, thread_id, msg, [gap.id]);
    return { ok: true };
  },
  // A COMMENT'S AGENT PASSAGE on a saved book or paper, asked again (`redo`) or with its instruction changed and asked (`edit`): the thread the link made, its
  // message the owner's own (a reply by an agent or anyone else is refused), the same gap moves as the drawer's (`POST /gap` refill; the message edit that rewords
  // a /tk line). When the passage has been written again the comment's entry in the document's running note is made again in place (library-notes refresh).
  // the owner's own first message of a comment on a book or paper, changed from the Hub (library-note.mjs edit); the comment's entry in the running note follows
  libraryEdit: ({ key, thread_id, text, ts }) => {
    const r = libraryNote.edit({ key, thread_id, text, ts });
    if (r.ok && !r.same) {
      const page = store.readPageByKey(key);
      if (page) broadcast({ type: 'page', url: page.url });
      Promise.resolve(hubLibraryNotes.refresh(key, thread_id)).catch(e => console.warn(`[hub-library] note entry: ${String((e && e.message) || e).slice(0, 120)}`));
    }
    return r;
  },
  libraryGap: ({ key, thread_id, ts, gap_id, action, instruction }) => {
    const page = hubLibrary.has(key) ? store.readPageByKey(key) : null;
    if (!page) return { code: 'unknown' };
    const thread = store.findThread(page, thread_id);
    const msg = thread && thread.via === 'hub-link' ? (thread.msgs || []).find(m => m && m.ts === ts) : null;
    if (!msg) return { code: 'unknown-thread' };
    if (!ownerTyped(msg)) return { code: 'not-yours' };
    const at = (msg.gaps || []).findIndex(g => g && g.id === gap_id);
    const gap = at >= 0 ? msg.gaps[at] : null;
    if (!gap || gap.kind === 'impyrt' || gap.mode === 'removed') return { code: 'no-passage' };
    if (gap.mode === 'edited-by-reader' || gap.mode === 'adopted-by-reader') return { code: 'edited-on-computer' };
    if (!['filled-by-agent', 'failed'].includes(gap.mode)) return { code: 'not-now' };
    if (!(gapBudget(page.url).left > 0)) return { code: 'limit' };
    let ids;
    if (action === 'redo') {
      if (!canGapMove(gap, 'pending')) return { code: 'not-now' };
      gapMove(gap, 'pending');
      ids = [gap.id];
    } else {
      const w = withInstruction(msg.text, at, instruction);
      if (w.error) return { code: 'bad-instruction', say: w.error };
      msg.text = w.text;
      ids = attachGaps(null, msg);
      if (!ids.length) return { code: 'bad-instruction', say: 'nothing to ask' };
    }
    store.savePage(page);
    broadcast({ type: 'page', url: page.url });
    const filled = startGaps(page, thread_id, msg, ids);
    Promise.resolve(filled).then(() => hubLibraryNotes.refresh(key, thread_id)).then(r => { if (r && r.ok === false) console.warn(`[hub-library] note entry not changed (${r.code}): ${String(r.say || '').slice(0, 160)}`); })
      .catch(e => console.warn(`[hub-library] note entry: ${String((e && e.message) || e).slice(0, 120)}`));
    return { ok: true, thread_id, ts };
  },
  // (hub-link.mjs has checked the thread is untouched since filing; here again: the filed message alone)
  discard: ({ url, thread_id, ts }) => {
    const page = store.readPage(url);
    const i = page ? page.threads.findIndex(t => t && t.id === thread_id && t.via === 'hub-link' && (t.msgs || []).length === 1
      && t.msgs[0].ts === ts) : -1;
    if (i < 0) return { ok: false };
    store.deleteRuns(store.pageKey(page.url), store.runIdsOf(page.threads[i].msgs));
    page.threads.splice(i, 1);
    store.savePage(page);
    broadcast({ type: 'page', url: page.url });
    noteDecisions(page);
    return { ok: true };
  },
  settleStale: ({ url, thread_id, ts }) => {
    const page = store.readPage(url);
    const thread = page && store.findThread(page, thread_id);
    const msg = thread && thread.via === 'hub-link' ? (thread.msgs || []).find(m => m && m.ts === ts) : null;
    let moved = false;
    for (const g of (msg && msg.gaps) || []) {
      if (g && g.mode === 'pending' && !fillLive(fillKey(page.url, thread_id, ts, g.id)) && canGapMove(g, 'failed')) { gapMove(g, 'failed', { reason: 'interrupted' }); moved = true; }
    }
    if (moved) { store.savePage(page); broadcast({ type: 'page', url: page.url }); }
  },
  // (`state`: the queue's own, so a post waiting behind a paused one is told `held`; `can`: what the failed run offers the owner now)
  queue: () => { const run = blygPublish.current(); const q = blygQueue.view(); return { state: q.state, entries: q.entries, run: run ? { id: run.id, mode: run.mode, confirm: run.confirm, can: run.can || [] } : null }; },
  // the owner's Try again / Forget it on the post the queue is paused on: the run's own functions, through the queue
  runAction: ({ entry, action }) => blygQueue.runAction({ entry, action }),
  readPage: url => store.readPage(url),
  log: line => console.log(`hub-link: ${line}`),
  // (tests only: PLUGIN_HUB_LINK_PER_MINUTE raises the request limit so a test can poll)
  perMinute: Number(process.env.PLUGIN_HUB_LINK_PER_MINUTE) || undefined,
});

function blygMark(rec, answer, quote = null) {
  if (answer === undefined || !rec) return;
  blygMod.restamp(rec, blygMod.stampFor(answer, { quote }));
}

// The library has no page to visit and nothing to POST /page it into being, so
// it is created by the first message written into it — exactly when a real
// page's session is created, and for the same reason: an empty record nobody
// has spoken into is not worth keeping.
function ensureLibrary(url) {
  if (!store.isLibrary(url)) return null;
  return store.upsertPage({ url: store.LIBRARY_URL, title: store.LIBRARY_TITLE, site: '' });
}

// Hosted-mode gatekeepers. In local mode every one of these is a no-op: the
// owner is the only person who can reach the port.
// owner-only: the acts that spend the owner's machine (bots, relays) or write
// outside .botference (the Obsidian vault), plus destroying other people's work
// a document whose text and pictures were moved to the trash (library-space.mjs) is `full` again the moment the reader sends them again: opening it in
// the extension re-saves them, and the record (its threads, ids) is not touched by that: only the holding moves, through the one function
function backOnMachine(url) {
  try { const k = store.pageKey(url); if (store.holdingOf(k) === 'trimmed') store.setHolding(k, 'full'); } catch (e) { console.warn(`[holding] ${String((e && e.message) || e).slice(0, 100)}`); }
}
function notOwner(req, res) {
  if (hosted.isOwner(req)) return false;
  req.resume(); // the body is never read: drain it so the client sees the 403
  fail(res, 403, 'owner only — ask the owner to do that');
  return true;
}
// who is writing. A guest with no name (or one that would impersonate the
// An HTML form cannot send a boolean: a checked box arrives as "on", an
// unchecked one does not arrive at all, and the reading room's own buttons post
// "" or "0". So `false`, `'false'`, `''` and `'0'` are all NO and everything
// else that is present is YES — with `whenAbsent` naming what a missing field
// means, because that differs by route and is the only thing that ever did.
const formBool = (v, whenAbsent) =>
  (v === undefined ? whenAbsent
    : !(v === false || v === 'false' || v === '' || v === '0'));

// owner) is refused before anything is stored.
function authorOf(req, res) {
  const me = hosted.identity(req);
  if (me.error) { fail(res, me.code, me.error); return null; }
  return me;
}

// --- answering a suggestion card -------------------------------------------
//
// The three /suggest-* routes all begin the same way: the page, the message
// carrying the stack, and the blog record that says which file the cards are
// about. Resolved once here so that all three refuse the same things in the
// same words — and so that the SOURCE OF TRUTH for "which file may this write"
// is the companion's own mapping (blog.blogPageFor) rather than anything the
// request body says. A card never carries a path, and no request can name one:
// the reader accepting a proposal on this page can only ever change the file
// this page renders from.
function suggestTargetOf(req, res, data) {
  // The first six lines were `addressedMsg` character for character — the same
  // page, the same target, the same two 404s in the same words. It calls it
  // now, so the two doors cannot start refusing the same thing differently.
  const at = addressedMsg(req, res, data);
  if (!at) return null;
  const { page, target, found } = at;
  const bg = blogOf(page.url);
  if (!bg || !bg.confirmed || !bg.source_path) {
    fail(res, 409, 'this page has no confirmed markdown source to change');
    return null;
  }
  if (!bg.suggest_mode && !ownedSource(bg)) { fail(res, 409, 'this page is not in suggest mode'); return null; }
  return { page, target, msg: found.msg, bg };
}

// The loop the turn-end census closes, closed for an ACCEPT instead.
//
// An accepted card writes the source file outside any turn — no bridge ran, so
// no turn-end fires — and the tab would otherwise sit on the old rendering
// forever. So the same census is taken around the write and the same
// `blog-files` event is broadcast, which content.js already knows how to
// answer: `page_changed` true → reload, and the reader watches their post come
// back with the change in it. Track changes on the page then comes free,
// because the file really did move.
//
// `collateral` is deliberately absent from this payload: nothing here was
// discovered by a diff. The change is the card the reader just pressed.
function announceBlogWrite(url, bg, before) {
  const changed = workspace.diffScans(before, blog.scanSite(bg.root, bg.kind));
  if (!changed.length) return;
  const own = path.relative(bg.root, bg.source_path).split(path.sep).join('/');
  const payload = {
    type: 'blog-files',
    url,
    root: bg.root,
    serve_origin: bg.serve_origin,
    source: own,
    count: changed.length,
    page_changed: changed.includes(own),
    assets_changed: false,
    accepted: true,          // this one is the reader's own press, not a turn's edit
    files: changed.slice(0, workspace.CHANGED_LIST_MAX),
    at: new Date().toISOString(),
  };
  holdForRebuild(url, bg, payload);
  publishChanges(url, payload);
}

// --- rebuilding a book ------------------------------------------------------
// Jekyll rebuilds itself, so a Jekyll payload goes out as it is and the tab
// reloads onto jekyll's fresh render. jupyter-book does not: the page under
// _build/html stays the OLD build until something runs the builder. So where
// the reader's own row names a `rebuild` command (blog.rebuildOf — the owner's
// command, never a bot's, never git), the census's reload is HELD: the
// payload goes out now saying `rebuilding` (the drawer says so in one line),
// the build runs in the root (rebuild.mjs — debounced, one at a time per
// root, output to the companion log, never blocking anything), and when it
// ends a second `blog-files` carries the reload the first one held back —
// or, if the build failed, says so and reloads nothing.
//
// A row with no `rebuild` is left exactly as a Jekyll payload: the census
// still reloads the tab, and the drawer's source card tells the reader that
// the book is rebuilt by hand.
const rebuilder = createRebuilder({
  log: line => console.log(line.length > 600 ? `${line.slice(0, 600)}…` : line),
  delayMs: Math.max(0, Number(process.env.PLUGIN_REBUILD_DEBOUNCE_MS) || 1500),
});
function holdForRebuild(url, bg, payload) {
  if (!bg || !bg.rebuild || !payload || !payload.count) return;
  const wanted = !!payload.page_changed;
  payload.page_changed = false;
  payload.rebuilding = true;
  rebuilder.schedule({ root: bg.root, rebuild: bg.rebuild }, res => {
    publishChanges(url, {
      type: 'blog-files',
      url,
      root: bg.root,
      serve_origin: bg.serve_origin,
      source: payload.source,
      count: payload.count,
      files: payload.files,
      rebuilt: true,
      rebuild_ok: !!res.ok,
      // a failed build left the old pages in place: reloading onto them
      // would show the reader nothing new and say nothing about why
      page_changed: wanted && !!res.ok,
      ...(res.ok ? {} : { rebuild_tail: (res.tail || []).slice(-4).join('\n').slice(0, 800) }),
      at: new Date().toISOString(),
    });
  });
}

// --- running a python block ------------------------------------------------
// The code that runs is the code that is STORED: a request names a message and
// a block ordinal, and the companion takes the block out of that message's own
// text. Nothing executable ever arrives on the wire.
const RUN_OFF = 'running code is switched off on this companion (run_python in config.json)';
const runEnabled = () => store.readConfig().run_python !== false;
const runKey = (page, target, ts, i) => `${store.pageKey(page.url)}|${target}|${ts}|${i}`;

// the message a /run or /run-cancel body is pointing at, or a refusal already
// written to the response
function addressedMsg(req, res, data) {
  const page = pageOf(req, res, data);
  if (!page) return null;
  const target = data.thread_id || store.PAGE_CHAT;
  const msgs = store.msgsOf(page, target);
  if (!msgs) { fail(res, 404, 'unknown thread'); return null; }
  const found = store.resolveMsg(msgs, pick(data));
  if (!found) { fail(res, 404, 'unknown message'); return null; }
  return { page, target, found };
}

// …and its twin for the eight routes that want the THREAD and not a message in
// it. The same three lines — page, thread, 404 in the same words — were written
// out at every one of them, which is how a tree ends up with more than one
// spelling of "unknown thread". Returns null having already answered the
// request, so a caller's whole prologue is `const at = threadOf(req, res, data); if
// (!at) return;`.
function threadOf(req, res, data) {
  const page = pageOf(req, res, data);
  if (!page) return null;
  const thread = store.findThread(page, data.thread_id);
  if (!thread) { fail(res, 404, 'unknown thread'); return null; }
  return { page, thread };
}

function startRun(req, res) {
  return readBody(req, res, async data => {
    if (!runEnabled()) return fail(res, 409, RUN_OFF);
    const at = addressedMsg(req, res, data);
    if (!at) return;
    const { page, target, found } = at;
    const index = Number(data.block_index);
    const picked = run.blockAt(found.msg.text, index);
    if (picked.error) return fail(res, 400, picked.error);
    const key = store.pageKey(page.url);
    const cancelKey = runKey(page, target, found.msg.ts, index);
    if (run.isRunning(cancelKey)) return fail(res, 409, 'that block is already running');
    // a re-run REPLACES: the previous run's directory (figures and all) goes
    // before the new one is made, so a block never accumulates output
    const prev = (found.msg.runs || {})[String(index)];
    if (prev && prev.run_id) store.deleteRunDir(key, prev.run_id);

    const runId = run.newRunId();
    let result;
    // runPython answers rather than throws (a missing python3 is a result), so
    // anything caught here is the filesystem — and a request that dies silently
    // leaves the drawer spinning for ever
    try {
      result = await run.runPython({
        dir: store.runDir(key, runId), code: picked.block.code, runId, key: cancelKey,
      });
    } catch (e) {
      store.deleteRunDir(key, runId);
      return fail(res, 500, `could not run that block: ${(e && e.message) || e}`);
    }
    // The record may have moved while python was running — the message could
    // have been edited, deleted, or answered into. Re-resolve against what is
    // on disk NOW and store the result there; if the message is gone, so is the
    // reason to keep its output.
    const fresh = store.readPage(page.url);
    const msgs = fresh && store.msgsOf(fresh, target);
    const again = msgs && store.resolveMsg(msgs, pick(data));
    if (!again) {
      store.deleteRunDir(key, runId);
      return ok(res, { run: { ...result, figures: [] }, block_index: index, stored: false });
    }
    store.setRun(again.msg, index, result);
    store.savePage(fresh);
    broadcast({ type: 'page', url: fresh.url });
    ok(res, { run: result, block_index: index, stored: true,
      ...(found.ambiguous ? { ambiguous: true } : {}) });
  });
}

// Stopping a run is killing its process group — the snippet and anything it
// started. The timeout is still the backstop; this is the reader saying so
// sooner. A run that had already finished answers honestly rather than 404ing:
// "there was nothing to stop" is a true and unalarming thing to say.
function cancelRun(req, res) {
  return readBody(req, res, data => {
    const at = addressedMsg(req, res, data);
    if (!at) return;
    const index = Number(data.block_index);
    if (!Number.isInteger(index) || index < 0) return fail(res, 400, 'block_index required');
    const key = runKey(at.page, at.target, at.found.msg.ts, index);
    ok(res, { cancelled: run.cancelRun(key) });
  });
}

// A figure is a file inside one run's directory and is served from there, under
// the same owner-only gate as the run that made it — never a web-accessible
// path and never unauthenticated. `key`, `run` and `name` are each validated
// into a shape that cannot leave the directory (40 hex, the run-id form, a bare
// png/svg basename), which is why this can be a path join at all.
// `as=json` answers with a data: URL instead of bytes: the drawer lives inside
// somebody else's page, and fetching through the extension's background worker
// is the only way it gets the owner's credentials onto the request.
function runFigure(req, res) {
  const q = new URLSearchParams(String(req.url || '').split('?')[1] || '');
  // `key` is what the server-rendered views already hold; `url` is what the
  // extension holds (a content script has no sha1 to hand). Same address.
  const key = q.get('url') ? store.pageKey(q.get('url')) : (q.get('key') || '');
  const id = q.get('run') || '';
  const name = q.get('name') || '';
  if (!/^[0-9a-f]{40}$/.test(key) || !run.isRunId(id) || !run.isFigureName(name)) {
    return fail(res, 400, 'bad figure address');
  }
  { const owner = store.readPageByKey(key); if (owner && !mayRead(owner, hosted.isOwner(req))) return fail(res, 404, 'unknown page'); }
  const file = path.join(store.runDir(key, id), name);
  fs.readFile(file, (err, buf) => {
    if (err) return fail(res, 404, 'no such figure');
    const mime = /\.svg$/i.test(name) ? 'image/svg+xml' : 'image/png';
    if (q.get('as') === 'json') {
      return ok(res, { mime, name, data_url: `data:${mime};base64,${buf.toString('base64')}` });
    }
    res.writeHead(200, storedFileHead(mime)).end(buf);
  });
}

// ---- Following routes ---------------------------------------------------------
const FOLLOWING_SETTING_KEYS = [...Object.keys(followingMod.FOLLOWING_NUMBERS), 'my_origins', 'inbox_api_url', 'inbox_token_file', 'hub_theme_dir'];
// the theme folder may not be inside the companion's own data folders
const THEME_FORBIDDEN = [store.BASE_DIR, store.DIR];
const themeNow = () => hubTheme.themeState(followingMod.followingSettingsOf(store.readConfig()).settings.hub_theme_dir, THEME_FORBIDDEN);
const followingNeedsChecks = () => {
  if (!blygChecksOn()) throw new Error('Blygger checks are off on this companion (blyg_checks), so Following asks no site anything');
};
// "Read here": the post's own item document, sanitised, becomes the snapshot of the post's page record (hubread.mjs).
async function readHere(data) {
  const key = String(data.key || '');
  const replace = [true, 1, '1', 'true'].includes(data.replace);
  const rec = following.itemByKey(key);
  if (!rec || rec.kind === 'withdrawn') throw new Error('no such post');
  const existing = store.readPage(following.recordUrlOf(rec));
  if (existing && existing.hub && !replace) { following.openedHere(key); return { url: `/a/${store.pageKey(existing.url)}`, kept: true }; }
  followingNeedsChecks();
  const post = await following.fetchPost(key);
  const held = holdPost({ store, applyAnswer: blygMod.applyAnswer, post, replace });
  following.openedHere(key);
  broadcast({ type: 'page', url: held.page.url });
  return { url: `/a/${held.key}`, text_from: held.text_from, orphaned: held.orphaned };
}
function handleFollowing(route, req, res) {
  // Cross-site requests are refused outright (defence in depth beyond the Origin check every route has had): a
  // browser says where a request came from in Sec-Fetch-Site; reading a page may also come from nowhere (typing the
  // address, a bookmark: 'none'), every change must come from this very site. No header at all (curl, node) passes.
  const site = String(req.headers['sec-fetch-site'] || '');
  const fromAllowed = req.method === 'GET' ? ['', 'same-origin', 'none'] : ['', 'same-origin'];
  if (!fromAllowed.includes(site)) { req.resume(); return fail(res, 403, 'refused: Following answers only this site\'s own pages'); }
  const q = new URLSearchParams(req.url.split('?')[1] || '');
  const settings = () => followingMod.followingSettingsOf(store.readConfig());
  // each entry carries the highlights already made on its page record, so the Feed can draw them
  const withThreads = v => {
    for (const e of v.entries || []) {
      const page = e.head.record_url ? store.readPage(e.head.record_url) : null;
      e.head.threads = page && page.hub ? (page.threads || []).map(t => ({ id: t.id, quote: t.quote, prefix: t.prefix, suffix: t.suffix, ordinal: t.ordinal, occurrences: t.occurrences, orphaned: !!t.orphaned })) : [];
    }
    return v;
  };
  const viewOf = () => withThreads(following.view({ view: q.get('view') || 'feed', filter: q.get('filter') || 'all', mine: settings().settings.my_origins,
    limit: Math.max(1, Math.min(Number(q.get('n')) || (q.get('view') === 'archive' ? followingMod.LIMITS.archivePage : followingMod.LIMITS.feedEntries), 1000)),
    q: q.get('q') || '' }));
  const say = fn => async data => {
    try { return ok(res, await fn(data)); } catch (e) { return fail(res, 400, String((e && e.message) || 'failed').slice(0, 300)); }
  };
  if (route.path === '/following/data') return ok(res, { ...viewOf(), settings: settings().settings });
  if (route.path === '/following/read-here') {
    return readBody(req, res, async data => {
      try {
        const out = await readHere(data);
        if (data._form) return res.writeHead(303, { location: out.url, 'cache-control': 'no-store' }).end();
        return ok(res, out);
      } catch (e) {
        const msg = String((e && e.message) || 'failed').slice(0, 300);
        return fail(res, 400, msg);
      }
    });
  }
  return readBody(req, res, say(async data => {
    switch (route.path) {
      case '/following/open': return following.open(String(data.key || ''), Number.isInteger(data.version) ? data.version : 0);
      case '/following/hold': {
        // no request: the held text and the record's identity (both from the post's item document) become the page record
        const ref = data.key ? String(data.key) : { origin: String(data.origin || ''), id: String(data.id || '') };
        const held = holdPost({ store, applyAnswer: blygMod.applyAnswer, post: following.heldPost(ref) });
        return { url: held.page.url, path: `/a/${held.key}`, kept: held.kept };
      }
      case '/following/follow': followingNeedsChecks(); return await following.follow(String(data.url || ''));
      case '/following/unfollow': return { removed: following.unfollow(String(data.origin || ''), { forget: data.forget === true }) };
      case '/following/state': return { state: following.stateRequest(data) }; // pause, resume, or retry a paused reading back
      case '/following/import-preview':
        followingNeedsChecks();
        return { preview: await following.previewImport({ url: String(data.url || ''), text: String(data.text || '') }) };
      case '/following/import-confirm': return following.confirmImport(data.entries);
      case '/following/refresh': return await following.refresh({ reason: 'demand' });
      case '/following/topup': return await following.topUp();
      case '/following/read': return await following.readRequest(data); // tick, untick or renew (following.mjs names the moves)
      case '/following/mention-read':
        if (data.all) return { seen: following.allMentionsSeen() };
        return { read: following.mentionSeen(String(data.key || '')) };
      case '/following/settings': {
        const cur = store.readConfig();
        const patch = {};
        for (const k of FOLLOWING_SETTING_KEYS) if (data[k] !== undefined) patch[k] = data[k];
        const { refused } = followingMod.followingSettingsOf({ ...cur, ...patch });
        const bad = refused.filter(k => k in patch);
        if (bad.length) throw new Error(`not valid: ${bad.join(', ')}`);
        if (patch.hub_theme_dir) {
          const th = hubTheme.themeState(patch.hub_theme_dir, THEME_FORBIDDEN);
          if (th.state === 'unreadable' && /data folders/.test(th.reason)) throw new Error(th.reason);
        }
        if (patch.inbox_token_file) {
          const why = inboxMod.tokenPathRefusal(patch.inbox_token_file, FOLLOWING_TOKEN_FORBIDDEN);
          if (why) throw new Error(why);
        }
        store.saveConfig(patch);
        following.reschedule();
        return { settings: settings().settings };
      }
      default: throw new Error('no such route');
    }
  }));
}

// A handler that throws must answer 500 and leave the companion running: an exception in a synchronous route, uncaught, would take the
// whole process (every page, every chat) down with it. Every request goes through here.
export function safeHandler(req, res) {
  // A hosted companion that takes Access tokens checks the request's token FIRST, once, before anything is routed
  // (the routes ask who is asking synchronously). The body is not read meanwhile: nothing has listened to it yet.
  if (access && HOSTED && !isLocalDirect(req)) {
    const go = () => { if (!req.destroyed) serveRequest(req, res); };   // a caller that hung up while we checked is not served
    access.resolve(req).then(go, go);
    return;
  }
  return serveRequest(req, res);
}
function serveRequest(req, res) {
  try { return handler(req, res); }
  catch (e) {
    console.error('plugin: handler threw:', e && e.message ? e.message : e);
    try {
      if (!res.headersSent) res.writeHead(500, JSON_HEAD);
      res.end('{"ok":false,"error":"internal error"}');
    } catch { /* the socket is gone: nothing more to say */ }
  }
}
// What happens to an error nothing caught. The companion serves one person's pages and runs their bots: an error in ONE request (a route
// that throws asynchronously, a rejected promise from a bot turn or a fetch) must not stop it, so it is logged and the process goes on.
// What is FATAL is what means it cannot serve at all: anything before it is listening, and a failure to bind (the port is taken, or not
// ours to take). One list, one function; out-of-memory and a killed process are not catchable and are not covered.
export const CRASH_ACTIONS = Object.freeze(['log', 'exit']);
export function crashPolicy(err, { listening }) {
  const code = err && err.code;
  if (!listening) return 'exit';
  if (code === 'EADDRINUSE' || code === 'EACCES') return 'exit';
  return 'log';
}
// The ONE thing done with an error nothing caught, whichever way it arrived (an uncaught exception or a rejected promise nobody awaited):
// crashPolicy decides, 'exit' ends the process (logged), 'log' says so and the companion goes on. `exit` and `log` are injectable so a
// test can see the decision without ending the test process.
export function crashHandler(what, err, { listening, exit = code => process.exit(code), log = (...a) => console.error(...a) }) {
  if (crashPolicy(err, { listening }) === 'exit') { log('plugin: fatal:', err && err.stack ? err.stack : err); exit(1); return 'exit'; }
  log(`plugin: ${what}, still serving:`, err && err.message ? err.message : err);
  return 'log';
}
export function handler(req, res) {
  // BEFORE ANYTHING ELSE, the name this request asked for. 421, and nothing about why in the body.
  if (hostBlocked(req)) { req.resume(); return res.writeHead(421, JSON_HEAD).end('{"ok":false,"error":"misdirected request"}'); }
  // one `url` or none: two of them are two parsers' worth of disagreement waiting to happen
  if (queryOf(req.url).getAll('url').length > 1) { req.resume(); return fail(res, 400, 'url given more than once'); }
  let url = req.url.split('?')[0];
  const draftCommandOnly = req.method === 'POST' && (url === '/draft-blog' || url === '/draft-blog/thread');
  if (draftCommandOnly) url = url === '/draft-blog/thread' ? '/thread' : '/reply';
  // WHICH PAGE IS ASKING (hosted.mjs originVerdict). A request on the bare
  // loopback from a website's page — any tab the owner has open can aim at
  // 127.0.0.1 — is refused before it can act as the owner, and gets no CORS
  // header, so the page cannot even read the refusal.
  const asker = originOf(req);
  if (asker === 'foreign' && isLocalDirect(req)) {
    req.resume();
    return fail(res, 403, 'refused: requests from other websites cannot use the companion');
  }
  { const why = sourceRefused(req); if (why) { req.resume(); return fail(res, 403, why); } }
  // THE HUB LINK (hub-link.mjs): its own principal, signed, BEFORE the sign-in gate and never through it (no owner session opens it,
  // and its signature opens nothing else). 404 for every path when unpaired.
  if (url.startsWith('/hub-link/')) return hubLink.handle(req, res, url);
  if (!hosted.isOwner(req)) guestReplies.add(res);
  // CORS, hosted only: the remote extension is cross-origin against a public
  // hostname. An origin that passed is echoed; a foreign one gets nothing; no
  // Origin keeps the wildcard, which is safe because API auth is a bearer
  // header — a wildcard can never carry the cookie the browsers use.
  if (HOSTED) for (const [k, v] of Object.entries(corsFor(req, asker, { credentials: HOSTED_AUTH !== 'password' }))) res.setHeader(k, v);
  if (req.method === 'OPTIONS') {
    if (!HOSTED) return fail(res, 404, 'not found');
    if (asker === 'foreign') return fail(res, 403, 'refused: this website may not call the companion');
    return res.writeHead(204, { 'content-length': '0' }).end();
  }
  // which way this companion signs people in: the mode's NAME and nothing else, so the extension knows whether to ask for a password
  if (HOSTED && req.method === 'GET' && url === '/auth-mode') return res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, auth: HOSTED_AUTH }));
  // the password routes exist only where passwords do
  if (HOSTED && HOSTED_AUTH === 'access' && (url === '/auth' || url === '/signout')) { req.resume(); return fail(res, 404, 'not found'); }
  if (HOSTED && req.method === 'POST' && url === '/auth') return hosted.authEndpoint(req, res);
  // A session in daily use never expires: past half its life it is re-issued
  // on the way past. setHeader (not writeHead) so every route below still
  // writes its own headers normally.
  if (HOSTED) {
    const fresh = hosted.refreshCookies(req);
    if (fresh) res.setHeader('set-cookie', fresh);
  }
  // Signing out CHANGES something, so it is a POST (from a page of ours, with a trusted Origin: the source check above has already refused
  // any other). A GET only shows the page with the button, so an <img> or a link cannot sign anybody out.
  if (HOSTED && url === '/signout') {
    if (req.method === 'POST') { req.resume(); return res.writeHead(303, { 'set-cookie': hosted.signOutCookies(), location: '/pages' }).end(); }
    if (req.method !== 'GET' && req.method !== 'HEAD') { req.resume(); return fail(res, 405, 'sign out with a POST'); }
    const nonce = newNonce();
    const html = '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sign out</title>'
      + `<style nonce="${nonce}">body{font:16px/1.6 -apple-system,Helvetica,Arial,sans-serif;max-width:30rem;margin:4rem auto;padding:0 1rem}</style></head><body>`
      + '<h1>Sign out?</h1><form method="POST" action="/signout"><button type="submit">Sign out</button></form> <a href="/pages">Back</a></body></html>';
    return res.writeHead(200, viewHead(nonce, html, { script: "'none'", connect: "'none'", img: "'self'" })).end(html);
  }
  // The tab icon, AHEAD of the gate on purpose. Browsers ask for /favicon.ico
  // whether or not a page linked one, and a gated one is a 401 in the network
  // log of every view plus a broken icon on the sign-in page itself. An
  // extension's own logo is not a secret, and this route reads exactly one
  // fixed file — there is no name to smuggle past the gate through it.
  if (req.method === 'GET' && (url === '/favicon.ico' || url === '/favicon.png')) {
    return fs.readFile(FAVICON, (err, buf) => {
      if (err) return fail(res, 404, 'not found');
      // png at /favicon.ico is what every browser since IE has accepted, and
      // it saves carrying a second copy of the same picture
      res.writeHead(200, {
        'content-type': 'image/png',
        'cache-control': 'public, max-age=86400',
      }).end(buf);
    });
  }
  if (!hosted.authorized(req)) return hosted.denied(req, res);
  // and a guest cannot read one by naming its address either
  if (!hosted.isOwner(req) && namesOwnerOnlyPage(queryOf(req.url).values())) return fail(res, 404, 'unknown page');

  // --- Following: the reader's private list of blygs (following.mjs) ------
  // Every route is in followingMod.ROUTES, behind the gate above, and the
  // owner's alone: it makes the companion fetch from the web and it is the
  // owner's reading. (test/following-server.test.mjs walks that table.)
  // The owner's theme files: only files directly in the theme folder, by name, behind the same gate (a guest may read an article
  // view that links them, so this is not owner-only; it serves styles and fonts and nothing else).
  if (req.method === 'GET' && url.startsWith('/hub/theme/')) {
    // the owner's reading pages wear it, and nobody else's do: owner only, like the Hub
    if (notOwner(req, res)) return;
    let name = '';
    try { name = decodeURIComponent(url.slice('/hub/theme/'.length)); } catch { return fail(res, 404, 'not found'); } // a malformed escape is not a file name
    const got = hubTheme.readThemeFile(followingMod.followingSettingsOf(store.readConfig()).settings.hub_theme_dir, name, THEME_FORBIDDEN);
    if (got.refused) return fail(res, 404, 'not found');
    return res.writeHead(200, storedFileHead(got.type, { 'cache-control': 'private, no-cache', 'content-length': String(got.body.length) })).end(got.body);
  }
  const followingRoute = followingMod.routeOf(req.method, url);
  if (followingRoute) {
    if (notOwner(req, res)) return;
    return handleFollowing(followingRoute, req, res);
  }
  if (req.method === 'GET' && (url === '/project-network/view' || /^\/network-assets\/(network\.(?:js|css))$/.test(url))) {
    if (notOwner(req, res)) return;
    const name = url === '/project-network/view' ? 'network.html' : path.basename(url);
    const file = path.join(PLUGIN, '../shared/network-ui', name);
    return fs.readFile(file, (err, data) => {
      if (err) return fail(res, 404, 'Project connections interface unavailable');
      // the page itself: its script and stylesheet are files of this origin (no inline script or style), it fetches and listens here
      const page = !name.endsWith('.css') && !name.endsWith('.js');
      res.writeHead(200, { 'content-type': name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'text/html; charset=utf-8', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', ...(page ? { 'content-security-policy': pageCsp('', { script: "'self'", style: "'self'", img: "'self' data:", connect: "'self'" }) } : {}) }).end(data);
    });
  }
  if (url === '/project-network' && req.method === 'GET') {
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const page = q.get('url') ? store.readPage(q.get('url')) : null;
    try {
      if (page) return ok(res, projectNetwork.pageView(page, q.get('root') || '', q.get('refresh') === '1'));
      const root = projectNetwork.rootFor({}, q.get('root') || '');
      projectNetwork.discover(root, q.get('refresh') === '1');
      return ok(res, { ...projectNetwork.graph.view(root, { refresh: q.get('refresh') === '1' }), roots: projectNetwork.roots(), surface: 'discuss' });
    } catch (e) { return fail(res, 400, e.message); }
  }
  if (req.method === 'POST' && url === '/project-network/link') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = store.readPage(String(data.url || ''));
      if (!page) return fail(res, 404, 'Unknown reading conversation');
      try {
        const result = projectNetwork.link(page, data);
        broadcast({ type: 'page', url: page.url });
        return ok(res, result);
      } catch (e) { return fail(res, 400, e.message); }
    });
  }
  if (req.method === 'POST' && url === '/project-network/edge') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      try {
        const root = projectNetwork.rootFor({}, data.root || '');
        projectNetwork.graph.changeLink(root, String(data.id || ''), String(data.action || ''));
        return ok(res, {});
      } catch (e) { return fail(res, 400, e.message); }
    });
  }
  if (req.method === 'POST' && url === '/project-network/output') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      try {
        const root = projectNetwork.rootFor({}, data.root || '');
        const file = fs.realpathSync(path.resolve(root, String(data.file || '')));
        const allowed = [path.join(root, 'projects'), ...blog.listSites().filter(s => blog.rootState(s.root) === 'yes').map(s => s.root)]
          .map(r => blog.realish(r)).find(r => file.startsWith(r + path.sep));
        if (!allowed) throw new Error('Choose a file inside a confirmed project or site');
        projectNetwork.graph.syncProjects(root);
        const result = projectNetwork.graph.registerOutput(root, { file, allowedRoot: allowed, project: String(data.project || ''), title: String(data.title || '') });
        return ok(res, { output: result.output });
      } catch (e) { return fail(res, 400, e.message); }
    });
  }

  // --- the vault's own hostname ------------------------------------------
  // On memory.botference.com the quiz IS the site: `/` is the page itself
  // rather than a redirect to somebody else's index, and everything that is
  // not the quiz or the session goes home rather than serving the reading
  // room at a second address (two homes for one archive is the confusion this
  // whole split exists to avoid). AFTER the gate, so the vault's new door is
  // exactly as shut as the old one.
  if (isMemoryHost(req)) {
    if (url === '/' && (req.method === 'GET' || req.method === 'HEAD')) url = '/quiz';
    else if (!MEMORY_PATHS.has(url)) {
      if (req.method === 'GET' || req.method === 'HEAD') return res.writeHead(302, { location: '/' }).end();
      return fail(res, 404, 'not found');
    }
  }

  // --- the reading room: collaborators without the extension -------------
  if (req.method === 'GET' && (url === '/' || url === '/pages')) {
    if (url === '/') return res.writeHead(302, { location: '/pages' }).end();
    // a book or paper the owner put away is not listed here (its record is untouched and /p/<key> still opens)
    const away = hubLibrary.putAwayKeys();
    const index = Object.fromEntries(Object.entries(visibleIndex(req)).filter(([k]) => !away.has(k)));
    const snapshots = new Set(Object.keys(index).filter(k => store.hasSnapshot(k)));
    // the same two filters the drawer's list has, as the query string: the
    // reading room has no client state, so a filtered archive is a LINK
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    // the library rides at the top of this view rather than as a row in it —
    // one conversation about the whole list underneath
    const nonce = newNonce();
    const html = pagesView({ index, me: hosted.identity(req), snapshots, nonce,
      // a guest's copy of the library carries no gap, as everywhere else (tkgaps.forGuest)
      library: hosted.isOwner(req) ? store.readPage(store.LIBRARY_URL) : forGuest(store.readPage(store.LIBRARY_URL)),
      libraryKey: store.pageKey(store.LIBRARY_URL),
      kind: q.get('kind') || '', tag: q.get('tag') || '',
      // how many questions are waiting, for the owner's own link to the quiz
      due: hosted.isOwner(req) ? questions.counts(questions.readVault()).due : 0 });
    return res.writeHead(200, viewHead(nonce, html)).end(html);
  }
  if (req.method === 'GET' && url.startsWith('/p/')) {
    const key = url.slice(3);
    const page = store.readPageByKey(key);
    if (!page || !mayRead(page, hosted.isOwner(req))) return fail(res, 404, 'unknown page');
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const notice = q.get('notice') || '';
    const nonce = newNonce();
    const html = pageView({ nonce,
      // a guest's copy of the page carries no gap, as everywhere else (tkgaps.forGuest)
      page: hosted.isOwner(req) ? page : forGuest(page), key, me: hosted.identity(req), notice, snapshot: store.hasSnapshot(key),
      // whose threads to show — the reading room has no client state, so a
      // margin narrowed to one commenter is a LINK, exactly as a filtered
      // archive is
      by: q.get('by') || '',
    });
    return res.writeHead(200, viewHead(nonce, html)).end(html);
  }

  // A PLOT THE AGENT MADE, shown live (tk-figure-serve.mjs): the owner only, one file of the site checkout's plots tree, checked by the
  // limits of tk-figures, answered with a CSP that sandboxes it (an opaque origin, scripts only) and no caching
  if (req.method === 'GET' && url === '/figure') {
    if (!hosted.isOwner(req)) return fail(res, 404, 'unknown page');
    const home = validateHome(store.readConfig().blyg_home);
    const r = readFigure(home.ok && home.settings && home.settings.top, queryOf(req.url).get('path') || '');
    if (!r.ok) return fail(res, r.status, r.error);
    if (r.buf) return res.writeHead(200, imageHeaders(r.type, r.buf.length)).end(r.buf);
    return res.writeHead(200, figureHeaders(r.html.length)).end(r.html);
  }

  if (req.method === 'GET' && url === '/health') {
    const me = hosted.identity(req);
    return ok(res, {
      capabilities: { draft_blog: 1 },
      ...(AUTHORING_ROOT ? { blog_authoring: {
        enabled: !!authoring.siteForRoot(AUTHORING_ROOT),
        ...(me.owner ? { root: AUTHORING_ROOT } : {}),
      } } : {}),
      // the WHOLE stable: 'running' the moment any bridge is up (the plugin's
      // own or a council's), and one queue depth across all of them
      bridge: bridgeState(),
      queue: chat ? totalQueue() : 0,
      // …and, since turns run several at a time, WHOSE. A single number could
      // answer "is the companion idle?" and never "is MY page's turn the one
      // running or the one waiting?" — which is the question a reader about to
      // restart the companion is actually asking. One row per page with
      // anything in flight or queued, newest state, control turns folded out
      // (they belong to no page).
      queues: chat ? queueRows() : [],
      bridges: NO_AGENTS ? null
        : { live: chat.size(), max: chat.cap(), workspace: workspaceChats.size,
          // children, not repos: one repo may run several posts at once now
          blog: [...blogChats.values()].reduce((n, p) => n + p.size(), 0) },
      // hosted only: a remote extension has to know its own standing before it
      // can render (or gray out) the owner's controls
      ...(HOSTED ? { hosted: true, owner: me.owner, handle: me.handle } : {}),
      // how many blygs the owner's Hub follows: the extension's feed icon asks it to decide whether to offer a choice of reader
      ...(me.owner ? { hub_follows: following.listBlygs().length } : {}),
    });
  }
  // the same standing on its own, for a client that only wants to ask "who am I"
  if (req.method === 'GET' && url === '/whoami') {
    const me = hosted.identity(req);
    return ok(res, { hosted: HOSTED, owner: me.owner, handle: me.handle, error: me.error });
  }
  // --- project artifact pages -------------------------------------------
  // A local file the council wrote, opened as a file:// page. Owner-only, all
  // four of them: the answers are absolute paths on this machine and the names
  // of this reader's projects, which is nobody's business over a tunnel.
  //
  // GET /project-page is the question content.js asks before it will attach to
  // a file: document at all — no artifact, no extension on that page.
  //
  // …and it carries the BLOG answer with it, in the same round trip. One kind
  // of local file that is not a council artifact is still a page: an HTML
  // explainer, an SVG figure or a markdown file sitting inside a site the
  // reader has DECLARED as theirs (blog.mjs — a `file:` url whose real path
  // lies inside a `blog_sites[].root`). content.js needs both answers before
  // it will decide whether to exist on a file: document at all, and asking
  // twice would double the only await in its boot.
  if (req.method === 'GET' && url === '/project-page') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const key = u ? store.normUrl(u) : '';
    const art = key ? artifactOf(key) : null;
    const bgu = key ? blogOf(key) : null;
    if (!art) return ok(res, { artifact: null, blog: bgu });
    return ok(res, {
      blog: bgu,
      artifact: {
        root: art.root,
        project_id: art.project_id,
        project_title: art.project_title,
        rel: art.rel,
        path: art.path,
        // How this url reached the artifact: its own file: address, or the
        // council's web UI at `/files/…` from an origin the reader has named
        // as their council (workspace.mjs says why that allowlist is the whole
        // of the trust). `ident_href` is set only in the second case — the
        // file: url of the same file, which is the identity BOTH views file
        // under, so the two are one Discuss page rather than twins.
        via: art.via || 'file',
        ...(art.ident_href ? { ident_href: art.ident_href } : {}),
        // where the full chats live on the web — the drawer's "open the full
        // chat" link. Owner-machine address by default; config can point it
        // at a hosted council instead.
        council_web: String(store.readConfig().council_web || 'http://localhost:4187'),
        // the reader's answer about this root, as ONE value ('unasked' |
        // 'yes' | 'no'); the drawer draws the question, the working page or
        // "left alone" from it. `confirmed` is the same answer read as a yes.
        state: art.state,
        confirmed: art.confirmed,
        // projects/<id>/TASKS.md: the project's own standing list, parsed
        // here so the drawer never parses markdown for it. Omitted when the
        // project keeps none — a missing key, not an empty section. Only on
        // a CONFIRMED root: an unconfirmed one is a folder the reader has
        // not yet said belongs to them, and reading its files into the
        // drawer would answer that question for them.
        ...(art.confirmed
          ? (t => (t.length ? { tasks: t } : {}))(
              workspace.projectTasks(art.root, art.project_id))
          : {}),
        // …and where this page would go if the reader published it: the
        // target's name and the public address of its directory, or null when
        // config.json names none. The drawer needs both before anything is
        // pressed — a button that says where it will put the page is a
        // different button from one that just says "publish".
        publish: (t => (t ? { name: t.name, url: t.url, push: t.push } : null))(
          publish.targetNamed('')),
      },
    });
  }
  // --- filing an ordinary page under council projects -------------------
  //
  // The picker's roster, and the act of filing. Owner-only for the same
  // reason /project-page is: the answer names this reader's projects and the
  // absolute paths of their council, which is nobody's business over a
  // tunnel.
  //
  // GET /projects?url= — every project in every CONFIRMED council root, with
  // a peek (recent chat titles, top-level file names) so the reader can tell
  // two similarly-named projects apart without opening either. `filed` names
  // the ones this page is already attached to, so the picker draws ticks
  // rather than having to ask a second question.
  if (req.method === 'GET' && url === '/projects') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const page = u ? store.readPage(u) : null;
    return ok(res, {
      projects: workspace.projectRoster(),
      filed: page ? store.projectsOf(page) : [],
      // …and the councils themselves, because one thing the picker offers is
      // not a project at all: starting a NEW one. That needs a root to start
      // it in, and only the reader knows which when there is more than one.
      roots: confirmedRoots(),
    });
  }
  // POST /page-projects {url, root, id, attach} — attach or detach one
  // project. Attaching is a READ: it changes what the envelope carries and
  // nothing else. The page keeps its lane, its bridge and its (absent) write
  // scope, so nothing here can strand a session on a child that still holds
  // it (SPEC, "a lane never moves off a live child").
  if (req.method === 'POST' && url === '/page-projects') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const target = String(data.url || '');
      const page = target ? store.readPage(target) : null;
      if (!page) return fail(res, 404, 'no such page');
      const root = workspace.realish(String(data.root || ''));
      const id = String(data.id || '');
      const attach = data.attach !== false;
      // A root the reader has not vouched for is not somewhere anything gets
      // filed — the same rule that decides whether an artifact gets a bridge.
      if (attach && (workspace.rootState(root) !== 'yes'
        || !workspace.listProjects(root).some(p => p.id === id))) {
        return fail(res, 400, 'no such project in a confirmed council');
      }
      const saved = store.filePageInProject(page.url, { root, id, attach });
      try { projectNetwork.graph.syncProjects(root); projectNetwork.graph.linkSource(root, saved, id, { attach }); }
      catch (e) { console.error('[project-network] filing:', e.message); }
      if (attach) rememberRoot(root);
      broadcast({ type: 'page', url: saved.url });
      return ok(res, { url: saved.url, filed: store.projectsOf(saved) });
    });
  }
  // --- lasso: bringing what the reader has read and said into a chat -----
  //
  // OWNER-ONLY, all three. The answers are the titles of this reader's
  // conversations and absolute paths on their machine, which is nobody's
  // business over a tunnel — the same reason the project routes above are
  // owner-only.
  //
  // GET /lasso?q=…&url=… — search everything the owner has (lasso.mjs). The
  // answer is OFFERS: chips the reader may click. Nothing is attached, nothing
  // is copied, and a search that finds nothing is `{results: []}` and not an
  // error. `url` is the page whose chat is asking, and is used only to say
  // which of the results are already on it.
  if (req.method === 'GET' && url === '/lasso') {
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const target = q.get('url') || '';
    const page = target ? store.readPage(target) : null;
    const attached = page ? lasso.attachmentsOf(page) : [];
    const query = String(q.get('q') || '');
    // A PATH the owner typed is not a search: `/lasso ~/papers/kalman.pdf`
    // means that file, and the drawer offers it as a single chip rather than
    // searching for the word "kalman.pdf" and finding nothing.
    if (lasso.looksLikePath(query)) {
      const r = lasso.resolveOwnerPath(query);
      if (r.error) {
        return ok(res, { query, results: [], attached, error: r.error,
          head: lasso.headline({ kind: 'error', error: r.error }) });
      }
      return ok(res, { query, attached, path: r.path,
        head: lasso.headline({ kind: 'file', title: path.basename(r.path) }),
        results: [{
          kind: 'file', id: r.path, title: path.basename(r.path),
          url_or_path: r.path, hit: r.path, when: '',
        }] });
    }
    // …and a LINK the owner pasted is not a search either. Searching the words
    // of a URL finds the page they are standing on and nothing else (which is
    // exactly what a reader reported); so the companion FETCHES it, here, on
    // this machine, and the chip carries a digest the bots can read without
    // anybody granting anything (lasso.lassoUrl).
    //
    // A link with words after it (`/lasso https://… can you see this?`) is
    // still a link: before, only a URL alone on the line counted, and the rest
    // fell through to a word search of the whole sentence. Each link found is
    // lassoed; the leftover words come back as `rest`.
    if (lasso.urlsIn(query).length) {
      const dir = page ? path.join(lasso.ATTACH_DIR, store.pageKey(page.url)) : lasso.WEB_DIR;
      return void lasso.lassoUrls(query, { dir, notPage: page ? store.pageKey(page.url) : '' })
        .then(r => ok(res, { query, attached, head: r.head, results: r.results,
          ...(r.rest ? { rest: r.rest } : {}),
          ...(r.error ? { error: r.error } : {}) }))
        .catch(e => ok(res, { query, attached, results: [],
          error: String((e && e.message) || e),
          head: lasso.headline({ kind: 'failed', error: `could not fetch: ${(e && e.message) || 'error'}`,
            host: lasso.hostOf(lasso.urlsIn(query)[0]) }) }));
    }
    const results = lasso.search(query, { limit: Number(q.get('limit')) || undefined });
    return ok(res, { query, results, attached,
      head: lasso.headline({ query, count: results.length }) });
  }
  // POST /attach {url, kind, id} — build the digest and put it on the chat.
  //
  // The digest is a FILE (`.botference/plugin/attachments/<pageKey>/<slug>.md`)
  // and the envelope carries its PATH — the pattern the page snapshot set. The
  // `summary` on each row is written by this companion, heuristically, out of
  // what the thing actually contains; it is never a bot turn, because asking a
  // model to summarize something before the reader has decided to use it
  // spends a turn on a decision that has not been made.
  if (req.method === 'POST' && url === '/attach') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      // A page chip whose saved copy is too thin to be the page (a failed
      // capture) gets the live page fetched first, so the digest written
      // below carries the article and not only the reader's notes on it
      // (lasso.liveForThin). Never fatal, and a no-op for every other kind.
      await lasso.prepareAttach({ kind: String(data.kind || ''), id: data.id });
      // …and the OTHER caller, which is not a page at all. The council's own
      // `/lasso` runs in the controller (Python), and the whole point of it
      // reaching this door is that there is ONE index and one digest writer on
      // this machine. So a `{sid}` ask BUILDS the digest and hands back its
      // path, and records nothing: a council chat's attachments live on the
      // controller's session record, which is the only place that knows about
      // them (SPEC, "one index, two records").
      const sid = String(data.sid || '');
      if (sid && !data.url) {
        if (!workspace.SID_RE.test(sid)) return fail(res, 400, 'not a chat id');
        const built = lasso.buildAttachment(lasso.councilDir(sid),
          { kind: String(data.kind || ''), id: data.id });
        if (built.error) return fail(res, 400, built.error);
        return ok(res, { sid, attachment: { ...built, at: new Date().toISOString() } });
      }
      const target = String(data.url || '');
      if (!store.readPage(target)) return fail(res, 404, 'no such page');
      const r = lasso.attach(target, { kind: String(data.kind || ''), id: data.id });
      if (r.error) return fail(res, 400, r.error);
      broadcast({ type: 'page', url: r.page.url });
      return ok(res, { url: r.page.url, attachment: r.attachment,
        attachments: lasso.attachmentsOf(r.page) });
    });
  }
  // POST /detach {url, path} — take one off. The digest this companion wrote
  // is deleted with it; the reader's own file it was copied from is not.
  if (req.method === 'POST' && url === '/detach') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const target = String(data.url || '');
      if (!store.readPage(target)) return fail(res, 404, 'no such page');
      const r = lasso.detach(target, String(data.path || ''));
      if (r.error) return fail(res, 400, r.error);
      broadcast({ type: 'page', url: r.page.url });
      return ok(res, { url: r.page.url, attachments: r.attachments });
    });
  }
  // POST /project-create {url, root, title} — start a NEW project and file
  // this page in it.
  //
  // The one place this companion writes inside a council root, and it does so
  // only from a click (workspace.createProject says the rest). Two ways to
  // this button and both of them are the reader's: the "new project" row at
  // the bottom of the picker, and a bot's `file-in: new "…"` offer, which is
  // an OFFER — bots do not create projects any more than they file pages.
  if (req.method === 'POST' && url === '/project-create') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const target = String(data.url || '');
      const page = target ? store.readPage(target) : null;
      if (!page) return fail(res, 404, 'no such page');
      // one confirmed council and no question to ask; several and the caller
      // must say which, because the drawer asked the reader
      const roots = confirmedRoots();
      const root = workspace.realish(String(data.root || '')) || (roots.length === 1 ? roots[0] : '');
      if (!root || !roots.includes(root)) {
        return fail(res, 400, roots.length
          ? 'say which council to start it in'
          : 'no council has been confirmed yet — open a file from one of your projects folders first');
      }
      const made = workspace.createProject(root, { title: data.title, why: data.why });
      if (!made.ok) return fail(res, made.status || 400, made.error);
      forgetArtifacts();          // a new project folder is a new artifact home
      rememberRoot(root);
      // …and the page goes into it, through the same door every other filing
      // goes through: creating a project for a page and not filing the page in
      // it would leave the reader one click from where they started.
      const saved = store.filePageInProject(page.url, { root, id: made.id, attach: true });
      try { projectNetwork.graph.syncProjects(root, { force: true }); projectNetwork.graph.linkSource(root, saved, made.id); }
      catch (e) { console.error('[project-network] new project:', e.message); }
      broadcast({ type: 'page', url: saved.url });
      return ok(res, { root, id: made.id, title: made.title,
        filed: store.projectsOf(saved) });
    });
  }
  // POST /make-artifact {url, root, id, brief} — turn this page into a page
  // IN that project.
  //
  // ONE TURN, IN THE PROJECT'S LANE. Not a new permission mechanism and not a
  // second kind of write scope: it is the child an artifact page under
  // `<root>/projects/<id>/` would use, with the same workspace, the same
  // per-project FIFO and the same one writable directory baked into its
  // environment at spawn (workspaceChatFor). The page keeps everything it had
  // — its own lane for its own turns, its own chat, no write scope of its own
  // — and this turn is BORROWED (chat.mjs `borrowed`): it takes a chat of its
  // own in the project rather than dragging the page's session across roots.
  //
  // The reply comes back into page chat like any other turn, because the
  // reader is standing on the page and that is where they are looking.
  if (req.method === 'POST' && url === '/make-artifact') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      const me = authorOf(req, res);
      if (!me) return;
      const u = store.normUrl(String(data.url || ''));
      const page = u ? store.readPage(u) : null;
      if (!page) return fail(res, 404, 'the companion has no record of this page');
      const filed = store.projectsOf(page);
      const root = workspace.realish(String(data.root || ''));
      const id = String(data.id || '');
      const hit = filed.find(p => p.root === root && p.id === id)
        // one project and no question to ask, exactly as the drawer draws it
        || (filed.length === 1 && !root && !id ? filed[0] : null);
      if (!hit) return fail(res, 400, 'file this page in a project first');
      if (workspace.rootState(hit.root) !== 'yes') return fail(res, 409, UNCONFIRMED_REASON);
      const dir = path.join(hit.root, 'projects', hit.id);
      if (!fs.existsSync(dir)) return fail(res, 400, 'that project is not in that council any more');
      const brief = String(data.brief || '').slice(0, 1000);
      // ONE writer. Two bots editing one file is a mess nobody asked for, and
      // there is no thread here to have addressed either of them — so claude
      // unless the brief opens by asking for codex.
      const route = /^\s*@codex\b/i.test(brief) ? '@codex' : '@claude';
      const key = store.pageKey(page.url);
      const text = workspace.artifactTurn({
        route, id: hit.id, root: hit.root,
        projectTitle: workspace.projectTitle(hit.root, hit.id),
        title: store.displayTitle(page) || page.title || page.url,
        url: page.url,
        snapshotPath: store.hasSnapshot(key) ? store.snapshotFile(key) : '',
        brief, page,
      });
      // What the READER sees they asked for. The turn itself is three hundred
      // words of instruction about slugs and <meta> tags — machinery, not
      // prose — so page chat gets the one sentence that is actually the ask,
      // for the reason the review preamble is visible: a turn nobody can see
      // asking for something reads as a bot going off on its own.
      const said = `Make an artifact of this page in ${workspace.projectTitle(hit.root, hit.id)}`
        + `${brief ? ` — ${brief}` : ''}`;
      const dedupe = dedupeCheck([key, store.PAGE_CHAT, me.handle, said]);
      if (dedupe.hit) return ok(res, { msg: dedupe.hit, deduped: true, queued: false });
      const msg = store.appendMsg(page, store.PAGE_CHAT, { author: me.handle, text: said });
      dedupe.remember(msg);
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      const lane = NO_AGENTS || !chat ? null : workspaceChatFor(hit.root, hit.id, dir);
      const s = await summon(page, store.PAGE_CHAT, text,
        { lane, borrowed: true, routeHint: `${route} ` }, me);
      return ok(res, { root: hit.root, id: hit.id, route, msg, ...s });
    });
  }
  // ---- Publish as blyg (blyg-run.mjs, blyg-note.mjs, blyg-home.mjs) -----------------------------------
  // The owner turns their own comment(s) on a page into a short post on their own site. EVERY route
  // here is owner-only (notOwner, first thing; a guest is told 403 and nothing else), and every POST is
  // JSON-only through readBody (a page on another site cannot send application/json without asking
  // first, and the Origin/Host rules at the top of this handler refuse it anyway). The two routes that
  // act on a run (confirm, retry, cancel, abandon) also need the run's own id and token, which only
  // the owner's client was ever handed. `pageOf` authorises the page actually found.
  //   GET  /blyg-home        the setting, whether it is usable, and the defaults (read only)
  //   GET  /blyg-home/page   a READ-ONLY page: is it valid, what is set, and the CLI lines that change it. The setting is NEVER
  //                          writable over HTTP (any write is 405, for everyone): `botference blyg-home set <file.json>` on the machine.
  //   GET  /blyg-publish/run the current run (a drawer that reloaded asks this)
  //   POST /blyg-publish/earlier {url, thread_id}   may this comment be added to the earlier post from its page? ({earlier} or null)
  //   POST /blyg-publish/start   {url, thread_id, scope:'one'|'above', join?:'add'|'new', outside?:'replace'}   Step A: write the note, run plan
  //   POST /blyg-publish/confirm {run, token}   Step C: apply, then publish
  //   POST /blyg-publish/retry   {run, token}   the failed step again (the owner's click)
  //   POST /blyg-publish/cancel  {run, token}   at the confirmation: the draft goes
  //   POST /blyg-publish/abandon {run, token}   a failed or interrupted run is given up
  //   POST /blyg-publish/queue-cancel {entry}   a queued post not yet running is taken out of the queue (nothing was written)
  //   POST /blyg-publish/queue-resume {}        "Try the queue again": lift a pause for the site or for an error
  //   (every answer that carries the run carries the publish queue too: `queue`, blyg-queue view)
  if (url.startsWith('/blyg-home') || url.startsWith('/blyg-publish/')) {
    // THE COMMAND SET IS NOT WRITABLE OVER HTTP, by anyone (the owner, the companion's own page, the extension): it decides what runs
    // on this machine. It is read from the config file; the owner changes it with `botference blyg-home set` on the machine.
    if (url.startsWith('/blyg-home') && req.method !== 'GET' && req.method !== 'HEAD') {
      req.resume();
      return res.writeHead(405, { ...JSON_HEAD, allow: 'GET' }).end(JSON.stringify({ ok: false, error: 'the Where my blyg lives setting is changed only on the machine: botference blyg-home set <file.json>' }));
    }
    if (notOwner(req, res)) return;
    // WHICH REQUESTS may reach these routes (blyg-request.mjs): the one place that rule is called. The publish routes answer only the
    // pinned extension's worker (the drawer), never a page, not even the companion's own.
    const refused = blygRequestRefusal(req, { origin: originOf(req), extensionIds: extensionIdsInForce(), sourceRefusal,
      publishRoute: url.startsWith('/blyg-publish/') });
    if (refused) { req.resume(); return fail(res, refused.status, refused.error); }
    // THE COMMAND SET IS SET ON THE MACHINE, never over a tunnel: it decides what gets run here. A remote owner session can use
    // the feature and read a redacted view (no paths, no commands), but cannot read the page or change the setting.
    const here = isLocalDirect(req);
    // THE OWNER'S VIEW IS PLAIN (blyg-run viewOf: no command output, no note path). What differs by where the owner is: the
    // troubleshooting log's PATH is given only to the owner on this machine (a remote owner gets the run id only), and a sentence
    // that holds an absolute path (a refusal of the site's) has it replaced for a remote owner.
    const scrub = t => String(t == null ? '' : t).replace(/(?<![\w:/.-])(?:\/[^\s/"'<>()\[\]]+){2,}\/?/g, '<path>');
    const runFor = v => {
      if (!v) return v;
      const c = { ...v };
      if (here) { if (v.log && v.log.id) c.log = { id: v.log.id, path: blygPublish.log.pathOf(v.log.id) }; return c; }
      c.failure = scrub(v.failure); c.interrupted_why = scrub(v.interrupted_why); c.abandon_failure = scrub(v.abandon_failure);
      if (v.tainted) c.tainted = scrub(v.tainted);
      if (v.cleanup) c.cleanup = { ...v.cleanup, said: scrub(v.cleanup.said) };
      // the preview site's address names this machine's server: no use to a remote owner (the picture is)
      c.preview_url = '';
      return c;
    };
    // the queue as the owner's client sees it (a remote owner: any sentence with a path in it scrubbed, as for the run)
    // the queue as the owner's client sees it: every sentence in it is a prepared one (a step's failure is the site's FIXED sentence or
    // none; a start's refusal is the runner's own sentence); for a remote owner each is scrubbed of paths, as the run view is, and the
    // place an unreadable queue file was kept is named only to the owner on this machine
    const queueFor = () => {
      const q = blygQueue.view();
      if (here) return q;
      const f = x => (x ? { ...x, ...(x.say !== undefined ? { say: scrub(x.say) } : {}), ...(x.line !== undefined ? { line: scrub(x.line) } : {}) } : x);
      return { ...q, paused: f(q.paused), entries: q.entries.map(e => ({ ...e, failure: f(e.failure) })),
        ...(q.unreadable ? { unreadable: { say: scrub(q.unreadable.say), file: '', at: q.unreadable.at } } : {}) };
    };
    const homeView = () => {
      const raw = store.readConfig().blyg_home;
      const v = validateHome(raw);
      return { settings: storable(raw), valid: v.ok, errors: v.errors,
        defaults: { template: DEFAULT_TEMPLATE, filename: DEFAULT_FILENAME, escape: DEFAULT_ESCAPE, confirm: DEFAULT_CONFIRM, confirms: CONFIRMS }, limits: BLYG_NOTE_LIMITS };
    };
    if (req.method === 'GET' && url === '/blyg-home') {
      const h = homeView();
      if (here) return ok(res, h);
      return ok(res, { redacted: true, valid: h.valid, confirm: (h.settings && h.settings.confirm) || h.defaults.confirm, note: 'The Where my blyg lives setting is read and changed only on the machine the companion runs on.' });
    }
    if (url === '/blyg-home/page' && !here) return fail(res, 403, 'the Where my blyg lives page is shown only on the machine the companion runs on');
    if (req.method === 'GET' && url === '/blyg-home/page') {
      const nonce = crypto.randomBytes(16).toString('base64');
      const h = homeView();
      return res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'none'; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' }).end(blygHomePage({ ...h, nonce }));
    }
    if (req.method === 'GET' && url === '/blyg-publish/run') {
      const v = validateHome(store.readConfig().blyg_home);
      return ok(res, { run: runFor(blygPublish.current()), confirm: v.ok ? v.settings.confirm : 'always', queue: queueFor() });
    }
    const acts = { '/blyg-publish/confirm': 'confirm', '/blyg-publish/retry': 'retry', '/blyg-publish/continue': 'carryOn', '/blyg-publish/cancel': 'cancel', '/blyg-publish/abandon': 'abandon', '/blyg-publish/forget': 'forget' };
    // THE PICTURE OF THE DRAFT (preview_url): the run id and token, never an address from the client. `/preview` says its state (and
    // starts a render when none is held, or `fresh` asks again); `/preview-image` answers the PNG bytes themselves, owner and pinned
    // extension only like every route here, with an image type, nosniff, no caching, at most preview-render MAX_PNG_BYTES.
    if (req.method === 'POST' && (url === '/blyg-publish/preview' || url === '/blyg-publish/preview-image')) {
      return readBody(req, res, data => {
        const r = blygPublish.previewOf({ id: String(data.run || ''), token: String(data.token || ''), theme: data.theme === 'dark' ? 'dark' : 'light', fresh: url === '/blyg-publish/preview' && data.fresh === 'yes' });
        if (!r.ok) return fail(res, r.status, r.error);
        if (url === '/blyg-publish/preview') return ok(res, { state: r.state });
        if (r.state !== 'ready' || !r.png) return fail(res, 404, 'no picture yet');
        return res.writeHead(200, { 'content-type': 'image/png', 'content-length': r.png.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin' }).end(r.png);
      });
    }
    if (req.method === 'POST' && url === '/blyg-publish/start') {
      return readBody(req, res, async data => {
        const page = pageOf(req, res, data);
        if (!page) return;
        if (store.isLibrary(page.url)) return fail(res, 400, 'the library has no comments to publish');
        // THE PRESS GOES THROUGH THE QUEUE: run at once when the runner is free and nothing waits (as before), else accepted at once
        // and queued (`queued`: its entry; `replaced`: it took the place of this thread's earlier waiting press)
        const r = await blygQueue.press({ page, threadId: String(data.thread_id || ''), scope: String(data.scope || ''), shown: String(data.confirm || ''), join: String(data.join || ''),
          post: String(data.post || ''), postVersion: String(data.post_version || ''), outside: String(data.outside || ''),
          extent: String(data.extent || 'whole'), upto: String(data.upto || ''), look: data.look === 'yes', prompts: String(data.prompts || '') });
        // a post changed outside the plugin: the refusal carries the question for the owner (the sentence and a count of lines)
        if (!r.ok && r.outside) return res.writeHead(r.status, JSON_HEAD).end(JSON.stringify({ ok: false, error: r.error, outside: r.outside }));
        if (r.ok && r.queued) return ok(res, { queued: r.queued, replaced: !!r.replaced, queue: queueFor() });
        return r.ok ? ok(res, { run: runFor(r.view), queue: queueFor() }) : fail(res, r.status, r.error);
      });
    }
    if (req.method === 'POST' && url === '/blyg-publish/earlier') {
      return readBody(req, res, data => {
        const page = pageOf(req, res, data);
        if (!page) return;
        const r = blygPublish.earlierOf({ page, threadId: String(data.thread_id || ''), busy: hubLinkPageBusy(page.url) });
        return r.ok ? ok(res, { earlier: r.earlier, own: r.own }) : fail(res, r.status, r.error);
      });
    }
    // "Try the queue again": the owner lifts a pause for the site or for an error (a run's pause is lifted by resolving that run)
    if (req.method === 'POST' && url === '/blyg-publish/queue-resume') {
      return readBody(req, res, () => {
        const r = blygQueue.resume();
        return r.ok ? ok(res, { queue: queueFor() }) : fail(res, r.status, r.error);
      });
    }
    if (req.method === 'POST' && url === '/blyg-publish/queue-cancel') {
      return readBody(req, res, data => {
        const r = blygQueue.cancel({ entry: String(data.entry || '').slice(0, 64) });
        return r.ok ? ok(res, { queue: queueFor() }) : fail(res, r.status, r.error);
      });
    }
    if (req.method === 'POST' && acts[url]) {
      return readBody(req, res, async data => {
        const r = await blygPublish[acts[url]]({ id: String(data.run || ''), token: String(data.token || ''), stop: data.stop === 'yes', sure: data.sure === 'yes' });
        if (r.ok) return ok(res, { run: runFor(r.view), queue: queueFor() });
        // a refusal that MOVED the run (the site's abandon failed: the run now offers Forget) carries the run as it now is
        if (r.view) return res.writeHead(r.status, JSON_HEAD).end(JSON.stringify({ ok: false, error: r.error, run: runFor(r.view) }));
        return fail(res, r.status, r.error);
      });
    }
    return fail(res, 404, 'not found');
  }
  // POST /publish {url, target?} — this project artifact, live on the
  // reader's own website.
  //
  // The end of the road: a page the bots made in a project folder, copied into
  // the reader's site repo, committed and pushed, and the host rebuilds. It is
  // three commands and one file copy (publish.mjs, which says at length what it
  // deliberately does NOT do to the reader's repository), and the only thing
  // this endpoint decides is that the page is a page it may publish at all: a
  // project artifact, in a council the reader has confirmed. Everything else is
  // an ordinary web page or a file loose on the disk, and neither of those is
  // this button's business.
  //
  // The result is REPORTED IN PARTS, because it can genuinely half-succeed: the
  // page is copied, the commit is made, and the push is the one that fails when
  // a laptop is off a network. `error` beside `commit` means "it is committed
  // and it is not pushed" — the state the reader would be in had they run the
  // commands themselves, and the one they know what to do about.
  if (req.method === 'POST' && url === '/publish') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const u = data.url ? store.normUrl(String(data.url)) : '';
      const art = u ? artifactOf(u) : null;
      if (!art) return fail(res, 400, 'only a project artifact page can be published');
      if (!art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
      const target = publish.targetNamed(data.target);
      if (!target) {
        return fail(res, 400, 'publish target not set up — add it to config.json');
      }
      const page = store.readPage(u);
      const r = publish.publishArtifact({
        target,
        srcPath: art.path,
        title: (page && store.displayTitle(page)) || art.rel,
      });
      if (!r.ok) return fail(res, 500, r.error || 'publishing failed');
      // …and the record remembers it, so the row says "published · 5m ago"
      // with the link rather than offering the same button again as if
      // nothing had happened. One target, one row: republishing the same page
      // updates it (the address does not change), which is the truth.
      if (page) {
        page.published = { target: r.target, url: r.public_url, commit: r.commit,
          at: new Date().toISOString(), ...(r.pushed ? {} : { pushed: false }) };
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
      }
      return ok(res, r);
    });
  }
  // The one-time answer to "treat <root> as your council?". Kept in the
  // plugin's own config.json, so it survives the companion and is asked once
  // per council rather than once per page.
  if (req.method === 'POST' && url === '/council-root') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const root = String(data.root || '');
      if (!root || !workspace.isCouncilRoot(workspace.realish(root))) {
        return fail(res, 400, 'not a council root');
      }
      const state = workspace.setRootState(root, !!data.confirm);
      forgetArtifacts();
      // every tab on a page under this root has to stop asking, or start working
      broadcast({ type: 'council-root', root: workspace.realish(root), state });
      ok(res, { root: workspace.realish(root), state });
    });
  }
  // --- blog source pages -------------------------------------------------
  // The reader's own site, served locally by `jekyll serve`, and the markdown
  // it was rendered from. Owner-only, all of it: the answers are absolute
  // paths on this machine, the contents of this reader's drafts folder, and —
  // at the end — a git push. None of that is a guest's business, and a tunnel
  // is exactly where it must not be.
  //
  // GET /blog-page?url= — is this url a page of a registered local site, which
  // source file is it from, and has the repo been confirmed? `null` for every
  // other address in the world, which is nearly all of them.
  if (req.method === 'GET' && url === '/blog-page') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const bg = u ? blogOf(store.normUrl(u)) : null;
    if (!bg) return ok(res, { blog: null });
    // …and whether the book can render a card before it is accepted
    // (preview.mjs), so the page asks for rendered previews only where one
    // can come back
    return ok(res, { blog: { ...bg, rendered_preview: !!preview.previewScript(bg) } });
  }
  // GET /blog-image?url=<page>&src=<ref> — a picture a suggestion card refers
  // to, read off the page's SOURCE tree (blog.imagePathFor: inside the root,
  // pictures only) and answered as a data: url for the drawer and the page's
  // proposal preview. Only asked when the served site has not got the file
  // (not built yet, or a Jupyter Book's _images/ copy). Display only; the
  // accept path never comes here. OWNER-ONLY, like /files.
  if (req.method === 'GET' && url === '/blog-image') {
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(String(req.url || '').split('?')[1] || '');
    const u = q.get('url') || '';
    const bg = u ? blogOf(store.normUrl(u)) : null;
    if (!bg) return fail(res, 404, 'not a blog page');
    const hit = blog.imagePathFor(bg, q.get('src') || '');
    if (!hit) return fail(res, 404, 'no such picture under this site');
    return fs.readFile(hit, (err, buf) => {
      if (err) return fail(res, 404, 'no such picture');
      if (buf.length > 12 * 1024 * 1024) return fail(res, 413, 'picture too large to preview');
      const ext = path.extname(hit).slice(1).toLowerCase();
      const mime = ext === 'svg' ? 'image/svg+xml' : ext === 'jpg' ? 'image/jpeg' : 'image/' + ext;
      return ok(res, { mime, bytes: buf.length, data_url: `data:${mime};base64,${buf.toString('base64')}` });
    });
  }
  // GET /blog-sites — every site the owner has declared, and whether each
  // repo has been vouched for. What the drawer's registration card lists.
  if (req.method === 'GET' && url === '/blog-sites') {
    if (notOwner(req, res)) return;
    return ok(res, {
      sites: blog.listSites().map(s => ({ ...s, state: blog.rootState(s.root) })),
      // …and the registered projects that are NOT in scope, with why
      // (`botference sites` prints these)
      skipped: blog.skippedMarkers(),
    });
  }
  // POST /sites/rescan — read ~/.botference/sites.json and every project's
  // `.botference/site.json` again (markers.mjs). What `botference site` calls
  // after it writes a marker, so a running companion takes the project in
  // without a restart; the start of this server does the same once. Owner
  // only, like every route that decides what the bots may write.
  if (req.method === 'POST' && url === '/sites/rescan') {
    if (notOwner(req, res)) return;
    return readBody(req, res, () => {
      const r = blog.rescanMarkers();
      forgetBlogPages();
      broadcast({ type: 'blog-sites' });
      return ok(res, {
        sites: r.sites.map(x => ({ ...x, state: blog.rootState(x.root) })),
        skipped: r.skipped,
      });
    });
  }
  // POST /blog-site {serve_origin, root, kind} — declare one. `{remove:true}`
  // undeclares it. THE OWNER'S ACT, never a bot's and never a page's: this is
  // the sentence "the site at this address is built from this folder of mine",
  // and nothing else in the companion is in a position to say it. Declaring is
  // not confirming — the repo still has to be vouched for (POST /blog-root)
  // before a write-enabled child is spawned against it.
  if (req.method === 'POST' && url === '/blog-site') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (data.remove) {
        const gone = blog.removeSite(String(data.serve_origin || ''));
        if (!gone.ok) return fail(res, 400, gone.error);
        forgetBlogPages();
        broadcast({ type: 'blog-sites' });
        return ok(res, { sites: gone.sites });
      }
      const added = blog.addSite({
        serve_origin: String(data.serve_origin || ''),
        root: String(data.root || ''),
        // no kind said → blog.addSite reads it off the tree (a _toc.yml
        // beside _config.yml is a Jupyter Book)
        kind: String(data.kind || ''),
        // the owner's rebuild command, for a kind whose builder does not
        // rebuild itself; refused for any other kind, and for git/gh
        rebuild: String(data.rebuild || ''),
      });
      if (!added.ok) return fail(res, 400, added.error);
      forgetBlogPages();
      broadcast({ type: 'blog-sites' });
      return ok(res, { site: added.site, state: blog.rootState(added.site.root) });
    });
  }
  // POST /blog-root {root, confirm} — the one-time answer to "may the bots
  // edit this repo?". Kept in the plugin's own config.json, asked once per
  // repo, and a NO is kept as firmly as a YES. Exactly the council-root
  // contract, because exactly the same thing hangs off it: a bridge child
  // spawned with that directory writable.
  if (req.method === 'POST' && url === '/blog-root') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const root = blog.realish(String(data.root || ''));
      if (!root || !blog.listSites().some(s => s.root === root)) {
        return fail(res, 400, 'that folder is not a declared blog site');
      }
      const state = blog.setRootState(root, !!data.confirm);
      forgetBlogPages();
      // every tab on a page of this site has to stop asking, or start working
      broadcast({ type: 'blog-root', root, state });
      return ok(res, { root, state });
    });
  }
  // POST /fte-route {url, batch} — a figure-editor batch (protocol v2), routed.
  // The owner's own ✎ edits to the post's PROSE are written straight into the
  // markdown here, by the companion, with no bot involved — but only where
  // the page words are a unique span of the source (ownership.proseEdit); a
  // quiet "your edit" marker goes on each. Everything else — figure text,
  // comments on a figure, prose that could not be placed exactly — is written
  // to a checklist file in the site's scratch folder, and the answer carries
  // the short chat message that names it. The extension posts that message
  // through the ordinary /reply path. Owner-only: it writes the owner's post.
  // A retry of the same batch gets the same answer and writes nothing twice.
  if (req.method === 'POST' && url === '/fte-route') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      const bg = blogOf(page.url);
      if (!bg || !bg.confirmed || !bg.source_path || bg.kind !== 'jekyll') {
        return fail(res, 409, 'this page has no confirmed markdown source of your site');
      }
      const batch = data.batch && typeof data.batch === 'object' ? data.batch : null;
      if (!batch || !figedits.BATCH_ID_RE.test(String(batch.batch_id || '')) || !Array.isArray(batch.edits) || !batch.edits.length) {
        return fail(res, 400, 'the batch is malformed');
      }
      for (const e of batch.edits) { const bad = figedits.badEdit(e); if (bad) return fail(res, 400, bad); }
      const key = `${page.url}|${batch.batch_id}`;
      const cached = fteRouted.get(key);
      if (cached) return ok(res, { ...cached, repeated: true });
      const routes = [];
      const marks = [];
      const before = blog.scanSite(bg.root, bg.kind);
      let wrote = 0;
      // every prose edit ever written into this post, by edit_id (the editor
      // keeps one id per draft across retries and new batches): a retry the
      // in-memory cache above has forgotten — the companion restarted, or the
      // batch id changed — must still never write the same edit twice
      const written = new Set((page.fte_written || []).map(w => w && w.edit_id));
      for (const e of batch.edits) {
        const region = String((e.source && e.source.region) || '');
        const prose = !figedits.isComment(e) && e.figure && e.figure.id === 'page-text'
          && region !== 'front-matter' && ownedSource(bg);
        if (!prose) { routes.push({ edit_id: e.edit_id, to: 'bots' }); continue; }
        if (written.has(e.edit_id)) { routes.push({ edit_id: e.edit_id, to: 'source', already: true }); continue; }
        const src = rawSource(bg.source_path);
        // a NEW paragraph (the editor's Enter, or its "+") is an insertion
        // after the paragraph it follows; every other prose item replaces words
        const para = figedits.isParagraph(e);
        const r = src == null ? { ok: false, reason: 'gone', detail: 'the post could not be read' }
          : para ? ownership.paragraphInsert(src, { after: e.source && (e.source.after_block || e.source.block),
            after_original: e.source && e.source.after_block_original, text: e.replacement }, pagePlainOf)
          : ownership.proseEdit(src, { original: e.original, replacement: e.replacement, block: e.source && e.source.block }, pagePlainOf);
        if (r.ok) {
          turnwatch.noteUserWrite(bg.source_path, r.after);
          fs.writeFileSync(bg.source_path, r.after);
          wrote++;
          written.add(e.edit_id);
          page.fte_written = [...(page.fte_written || []), { edit_id: e.edit_id, at: new Date().toISOString() }].slice(-300);
          routes.push({ edit_id: e.edit_id, to: 'source' });
          // a quiet "added by you" on what the page will show: each new
          // paragraph's rendered words, or the replacement
          if (para) for (const p of r.paragraphs) marks.push({ kind: 'yours', quote: pagePlainOf(p).replace(/\s+/g, ' ').trim() || p, by: 'you' });
          else marks.push({ kind: 'yours', quote: String(e.replacement), by: 'you' });
        } else if (r.reason === 'already') {
          routes.push({ edit_id: e.edit_id, to: 'source', already: true });
        } else {
          routes.push({ edit_id: e.edit_id, to: 'bots', reason: r.reason, detail: r.detail });
        }
      }
      if (marks.length) addMarks(page, marks);
      if (wrote) { store.savePage(page); broadcast({ type: 'page', url: page.url }); }
      if (wrote) announceBlogWrite(page.url, bg, before);
      const forBots = routes.filter(r => r.to === 'bots').length;
      let files = null;
      try { files = figedits.writeBatch(scratch.ensureScratch(bg.root), batch, routes); }
      catch (e) { if (forBots) return fail(res, 500, `the batch could not be saved: ${e.message}`); }
      const answer = { routes, wrote, files, summary: forBots && files ? figedits.summary(batch, routes, files) : '' };
      fteRouted.set(key, answer);
      if (fteRouted.size > 200) fteRouted.delete(fteRouted.keys().next().value);
      return ok(res, answer);
    });
  }
  // --- suggestion cards on a blog page -----------------------------------
  // The reader's answer to a proposal. Owner-only, all three, for the same
  // reason every route above is: the act at the end of them is a WRITE into a
  // folder on this machine that only the owner has vouched for, and a tunnel
  // is exactly where that must not be reachable.
  //
  // POST /suggest-accept {url, thread_id, ts, author, id} — accept one card.
  // The span is replaced in the markdown source (suggest.applyCard, which is
  // frontends/review's unique-span rule imported whole), jekyll rebuilds, and
  // the tab is told to reload the way a turn's own edit tells it. A span that
  // has drifted or occurs more than once is REFUSED: the card goes to
  // needs-manual with the reason on it and the file is not touched. Nothing
  // here ever guesses at a span.
  if (req.method === 'POST' && url === '/suggest-accept') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const at = suggestTargetOf(req, res, data);
      if (!at) return;
      const { page, bg, msg } = at;
      const card = store.findCardIn(msg, data.id);
      if (!card) return fail(res, 404, 'unknown suggestion');
      if (card.state !== 'open') return fail(res, 409, `that suggestion is already ${card.state}`);
      const before = blog.scanSite(bg.root, bg.kind);
      const r = suggest.applyCard(bg.source_path, card, { onWrite: turnwatch.noteUserWrite });
      if (!r.ok) {
        store.setCardState(card, 'needs-manual', { reason: r.reason, detail: r.detail });
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
        noteDecisions(page);
        // 200, not an error: the request was answered, and the answer is on
        // the card. A 4xx would leave the drawer showing a failed fetch and
        // the reader with no idea the card had changed state.
        return ok(res, { card, applied: false });
      }
      store.setCardState(card, 'applied');
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      noteDecisions(page);
      announceBlogWrite(page.url, bg, before);
      return ok(res, { card, applied: true });
    });
  }
  // POST /suggest-preview {url, thread_id, ts, author, id} — one open card,
  // RENDERED by the book's own preview script (preview.mjs): the chapter's
  // article as the notebook stands and as it would with the card applied,
  // for the page to diff and lay over itself. Reads only; the card's scratch
  // notebook lives in the site's scratch dir. A first build of a whole book
  // takes minutes, so the answer comes within a few seconds either way —
  // `{pending:true}` means the build is still going and to ask again.
  if (req.method === 'POST' && url === '/suggest-preview') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      const at = suggestTargetOf(req, res, data);
      if (!at) return;
      const card = store.findCardIn(at.msg, data.id);
      if (!card) return fail(res, 404, 'unknown suggestion');
      if (!preview.previewScript(at.bg)) return ok(res, { preview: { ok: false, none: true, why: 'this book has no preview script' } });
      return ok(res, { preview: await preview.renderCardWithin(at.bg, card, 20000) });
    });
  }
  // POST /suggest-reject {…, id} — turn one down. The file is not touched (it
  // never was), the card keeps the refusal so the reader can see what they
  // said no to, and the bot is told on its next turn in this conversation
  // (suggest.verdictBlock) rather than being left to assume it landed.
  if (req.method === 'POST' && url === '/suggest-reject') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const at = suggestTargetOf(req, res, data);
      if (!at) return;
      const card = store.findCardIn(at.msg, data.id);
      if (!card) return fail(res, 404, 'unknown suggestion');
      if (card.state === 'applied') return fail(res, 409, 'that suggestion has already been applied');
      // only an OPEN card can be turned down: a rejected one already was, and a
      // needs-manual or unreadable one was never on offer (no buttons draw)
      if (card.state !== 'open') return fail(res, 409, `that suggestion is already ${card.state}`);
      store.setCardState(card, 'rejected');
      store.savePage(at.page);
      broadcast({ type: 'page', url: at.page.url });
      noteDecisions(at.page);
      return ok(res, { card });
    });
  }
  // POST /suggest-accept-all {url, thread_id, ts, author} — a sweep's whole
  // stack, in document order, stopping LOUDLY at the first card that cannot be
  // placed (suggest.applyStack says why at length). The answer names what
  // landed, what stopped it and what was left untouched, and every card's own
  // state says the same thing where the reader is looking.
  if (req.method === 'POST' && url === '/suggest-accept-all') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const at = suggestTargetOf(req, res, data);
      if (!at) return;
      const { page, bg, msg } = at;
      const open = (msg.suggestions || []).filter(c => c.state === 'open');
      if (!open.length) return fail(res, 409, 'there is nothing left to accept here');
      const before = blog.scanSite(bg.root, bg.kind);
      const out = suggest.applyStack(bg.source_path, open, { onWrite: turnwatch.noteUserWrite });
      for (const id of out.applied) store.setCardState(store.findCardIn(msg, id), 'applied');
      if (out.stopped) {
        store.setCardState(store.findCardIn(msg, out.stopped.id), 'needs-manual',
          { reason: out.stopped.reason, detail: out.stopped.detail });
      }
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      // the debounce earns its keep here: one click, a stack of cards, ONE log
      noteDecisions(page);
      if (out.applied.length) announceBlogWrite(page.url, bg, before);
      return ok(res, {
        applied: out.applied.length,
        left: out.left.length,
        stopped: out.stopped ? { id: out.stopped.id, detail: out.stopped.detail } : null,
        cards: msg.suggestions,
      });
    });
  }
  // …and there is NO publish route here, deliberately. The reader's website
  // repository is theirs: nothing in this companion stages, commits, pushes,
  // branches or tags anything in a blog root, and the blog child is spawned
  // with git and gh denied outright (blog.deniedCommands). They put the site
  // live by their own hand, by their own route. See SPEC, "the site’s
  // repository is the reader’s alone", and blog.mjs’s header for why this is a
  // property of the KIND held in code rather than a setting that could travel.
  // The project's chat archive: every council session filed under it, newest
  // first, plus which one this page is currently bound to.
  if (req.method === 'GET' && url === '/project-sessions') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const art = u ? artifactOf(store.normUrl(u)) : null;
    if (!art) return fail(res, 404, 'not a project artifact page');
    if (!art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
    const page = store.readPage(store.normUrl(u));
    return ok(res, {
      project_id: art.project_id,
      project_title: art.project_title,
      root: art.root,
      current: (page && page.session_id) || null,
      sessions: workspace.listSessions(art.root, art.project_id),
    });
  }
  // One past chat's recent tail, read from the session record on disk. Never
  // from the bridge: replaying a conversation is not a turn, and a companion
  // whose bridge is asleep still has to be able to show it.
  if (req.method === 'GET' && url === '/project-session') {
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(String(req.url || '').split('?')[1] || '');
    const u = q.get('url') || '';
    const art = u ? artifactOf(store.normUrl(u)) : null;
    if (!art) return fail(res, 404, 'not a project artifact page');
    if (!art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
    const session = workspace.sessionTail(art.root, art.project_id, q.get('sid') || '');
    if (!session) return fail(res, 404, 'unknown session');
    return ok(res, { session });
  }
  // What the bots last changed under this project, if anything, since the
  // companion started. A tab whose socket was down across the turn (or that
  // has just reloaded because of it) asks here rather than missing it.
  // Owner-only like every other /project-* route: the answer is a list of
  // paths on the owner's machine.
  if (req.method === 'GET' && url === '/project-changes') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const art = u ? artifactOf(store.normUrl(u)) : null;
    if (!art) return fail(res, 404, 'not a project artifact page');
    if (!art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
    return ok(res, { changes: lastChanges.get(store.normUrl(u)) || null });
  }
  // The review round in flight on this page, if there is one. The broadcast is
  // the live channel; this is what a tab that opened (or refreshed, or was
  // asleep) mid-round asks so the strip is already right on its first paint
  // instead of appearing at the next turn boundary. Same owner gate as the rest
  // of the round machinery — a round is the owner's agents being spent.
  if (req.method === 'GET' && url === '/round') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const key = u ? store.normUrl(u) : '';
    const r = key ? rounds.get(key) : null;
    return ok(res, { round: r ? roundPayload(key, r) : null });
  }
  // Which chat this page is standing in. `{sid}` opens a past one, `{new:true}`
  // starts a fresh one — and both work by moving `session_id` on the page
  // record, because that field is ALREADY the whole of the resume machinery
  // (chat.mjs plans /resume when it is set and /new when it is not). Nothing
  // new had to be invented for this; the page simply points somewhere else.
  //
  // The page's own `page_chat` is the drawer's mirror of the chat it is
  // standing in, so it is replaced by the tail of the newly opened session —
  // a mirror of one conversation must never be shown under another.
  if (req.method === 'POST' && url === '/project-chat') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const u = store.normUrl(String(data.url || ''));
      const art = u ? artifactOf(u) : null;
      if (!art) return fail(res, 404, 'not a project artifact page');
      if (!art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
      const page = store.readPage(u)
        || store.upsertPage({ url: u, title: String(data.title || art.rel), site: art.project_id });
      if (data.sid) {
        const session = workspace.sessionTail(art.root, art.project_id, String(data.sid));
        if (!session) return fail(res, 404, 'unknown session');
        page.session_id = session.session_id;
        page.session_title = session.title;
        page.page_chat = session.msgs;
        // so the drawer can say "the last N of TOTAL messages" over the tail
        page.session_total = session.total;
        // where the mirror now stands: the session file's mtime. Everything
        // that reads this page afterwards compares against it and refills when
        // the council has written since (refillMirror).
        page.session_sync = workspace.sessionMtime(art.root, art.project_id, session.session_id);
        noteStanding(page.url, art, session.session_id);
      } else {
        page.session_id = null;
        page.session_title = '';
        page.page_chat = [];
        page.session_total = 0;
        page.session_sync = 0;
        standing.delete(page.url);
      }
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      ok(res, { session_id: page.session_id, session_title: page.session_title, page });
    });
  }

  // --- a fresh chat on ANY page, keeping the comments ---------------------
  //
  // The same act as the archive bar's "+ new", for every other page in the
  // building. Until this existed, a reader whose page chat had gone wrong —
  // a bot stuck on a misreading it kept restating — had exactly one remedy,
  // which was to delete the page, which deleted their comments too. The
  // margins are the expensive half of that pair.
  //
  // A project artifact page is DELEGATED to the route above, unchanged: its
  // chats live in the reader's council, its archive is the council's own, and a
  // second archive kept here would be a copy of something that already exists
  // and disagrees with it. Everywhere else the chat is set aside into the page
  // record (store.archiveCurrentChat) and the page is left standing in none,
  // which is all "/new next time" has ever meant (chat.mjs planSteps).
  //
  // What is NOT touched: threads. That is the whole point of the button.
  if (req.method === 'POST' && url === '/page-chat-new') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const u = store.normUrl(String(data.url || ''));
      if (!u) return fail(res, 400, 'url required');
      const art = artifactOf(u);
      if (art) {
        // …the project path, exactly: the same gate, the same clearing, the
        // same broadcast. `archived: 0` because nothing was put in a page-level
        // archive — the council holds this page's past chats and /project-sessions
        // is where they are listed.
        if (!art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
        const page = store.readPage(u)
          || store.upsertPage({ url: u, title: String(data.title || art.rel), site: art.project_id });
        page.session_id = null;
        page.session_title = '';
        page.page_chat = [];
        page.session_total = 0;
        page.session_sync = 0;
        standing.delete(page.url);
        store.savePage(page);
        forgetLiveChat(page.url);
        broadcast({ type: 'page', url: page.url });
        return ok(res, { archived: 0, session_id: null, project: true, page });
      }
      const page = store.readPage(u);
      if (!page) return fail(res, 404, 'the companion has no record of this page');
      const archived = store.archiveCurrentChat(page);
      store.savePage(page);
      forgetLiveChat(page.url);
      broadcast({ type: 'page', url: page.url });
      ok(res, { archived, session_id: null, page });
    });
  }
  // What has been set aside here, newest last, without the messages: the
  // chooser draws names and dates, and a page with ten archived chats should
  // not ship ten transcripts to paint a dropdown. GET /page is the same story
  // and answers the same summary.
  if (req.method === 'GET' && url === '/page-chat-archive') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    const page = u ? store.readPage(store.normUrl(u)) : null;
    if (!page) return fail(res, 404, 'the companion has no record of this page');
    return ok(res, { archive: store.chatArchiveSummary(page) });
  }
  // …and back again. A SWAP, never a restore: the chat being left behind goes
  // into the archive in the same motion, so there is no click here that can
  // lose a conversation.
  if (req.method === 'POST' && url === '/page-chat-open') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const u = store.normUrl(String(data.url || ''));
      const page = u ? store.readPage(u) : null;
      if (!page) return fail(res, 404, 'the companion has no record of this page');
      if (artifactOf(u)) return fail(res, 409, 'this page keeps its chats in your council — open one from the archive bar');
      const want = store.restoreArchivedChat(page, data.index);
      if (!want) return fail(res, 404, 'no such archived chat');
      store.savePage(page);
      forgetLiveChat(page.url);
      broadcast({ type: 'page', url: page.url });
      ok(res, { session_id: page.session_id, session_title: page.session_title,
        archive: store.chatArchiveSummary(page), page });
    });
  }

  // --- carrying the conversation into the council -------------------------
  // POST /continue-in-council {url, root?, project_id?, fresh?}
  //   → {ok, session_id, url, project_id, project_title, reused}
  //
  // The page chat and the margin comments, COPIED into the reader's council as
  // a chat of its own (council-handoff.mjs says why a copy, and why a clean
  // one rather than the plugin's own session file). The drawer opens `url` —
  // the council web UI with that chat open — in a new tab.
  //
  // Nothing about the page changes but a receipt: its chat keeps working, its
  // comments stay where they are, no bot is summoned. A second click with
  // nothing said in between hands back the same council chat (`reused`); with
  // something new it makes a fresh copy, because the council copy may have
  // moved on by then and splicing into it would rewrite the reader's history.
  //
  // Which council: the one named, else the one the reader used last (filing a
  // page, starting a project). Which project: the one named, else the ONE
  // project this page is filed under in that council, else none — the
  // council's Inbox, where /file or the chat's ⋯ menu files it later.
  //
  // Owner-only: it writes into the reader's council. Refused on a project
  // artifact page, whose chat already IS a council chat ("Open the full chat"
  // is the link there).
  if (req.method === 'POST' && url === '/continue-in-council') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const u = store.normUrl(String(data.url || ''));
      if (!u) return fail(res, 400, 'url required');
      const page = store.readPage(u);
      if (!page) return fail(res, 404, 'the companion has no record of this page');
      if (artifactOf(u)) return fail(res, 409, 'this page\u2019s chat is already in your council — use \u201cOpen the full chat\u201d');
      const roots = confirmedRoots();
      const asked = workspace.realish(String(data.root || ''));
      const root = asked || roots[0] || '';
      if (!root || !roots.includes(root)) {
        return fail(res, 400, roots.length
          ? 'that is not a council you have confirmed'
          : 'no council has been confirmed yet — open a file from one of your projects folders first');
      }
      const projectId = data.project_id != null
        ? String(data.project_id || '')
        : handoff.defaultProject(store.projectsOf(page), root);
      const key = store.pageKey(page.url);
      const r = handoff.continueInCouncil(page, {
        root, projectId,
        home: store.HOME,
        python: process.env.BOTFERENCE_PYTHON_BIN || process.env.PLUGIN_PYTHON || 'python3',
        councilWeb: String(store.readConfig().council_web || handoff.COUNCIL_WEB_DEFAULT),
        owner: String(store.readConfig().author || ''),
        snapshotPath: store.hasSnapshot(key) ? store.snapshotFile(key) : '',
        fresh: formBool(data.fresh, false),
      });
      if (!r.ok) return fail(res, 400, r.error);
      if (!r.reused) {
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
      }
      rememberRoot(root);
      return ok(res, {
        session_id: r.session_id, url: r.url, reused: r.reused,
        project_id: r.project_id,
        project_title: r.project_id ? workspace.projectTitle(root, r.project_id) : '',
      });
    });
  }

  // --- handing the whole margin review over ------------------------------
  // The reader has been down the page leaving comments in the margins. This
  // is the one button that gives all of it to the bots at once — and it FANS
  // OUT: one preamble turn into page chat saying a round is starting, then one
  // turn per OPEN thread, each queued AGAINST THAT THREAD, in page order
  // (workspace.reviewFanout owns the wording, the order, the routing and the
  // caps).
  //
  // Why fan-out rather than one digest turn: the bridge fixes a turn's target
  // when the job is QUEUED (chat.mjs, job.target) and posts the whole answer
  // back into that target, so a bot cannot choose a thread. Telling twenty
  // bots-worth of prose to "reply in each comment's thread" was therefore an
  // instruction nothing could obey, and the answers all landed in one page-chat
  // lump. Queueing the jobs against the threads is the only way the answers get
  // to the comments — and the companion, which does the queueing, is the only
  // thing that can decide it.
  //
  // Everything else is the ordinary path, deliberately. The preamble is
  // appended as a REAL user message in page chat (visible, editable, deletable,
  // in the session file), each per-thread turn goes through the same `summon`
  // as a tagged thread reply, and NOTHING here is a special case downstream:
  // the reply lands in the thread, store.appendMsg marks it addressed, the
  // drawer's "ready for review" section and the track-changes machinery take it
  // from there.
  //
  // What it does NOT do: resolve anything. The reader files the threads they
  // are satisfied with, one click each, the same as every other day.
  //
  // If the companion dies mid-round, whatever was still queued is lost exactly
  // as any queued turn is lost — there is no resume, and the reader's remedy is
  // the button they already have: the threads a bot never reached are still
  // open, so send review again sends precisely those.
  if (req.method === 'POST' && url === '/send-review') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      const me = authorOf(req, res);
      if (!me) return;
      const u = store.normUrl(String(data.url || ''));
      const art = u ? artifactOf(u) : null;
      // A round is not a thing only drafts can have. Any page the companion
      // knows can be reviewed — an article, a web PDF, a PDF on this machine,
      // a project artifact — because the machinery underneath is keyed on the
      // page url and never cared. What differs is the WORDING (see below) and
      // the wrap-up turn, not the gate. The one page that still refuses is an
      // artifact under a council root the reader has not vouched for: no turn
      // of any kind is queued there until they do.
      if (art && !art.confirmed) return fail(res, 409, UNCONFIRMED_REASON);
      const page = u ? store.readPage(u) : null;
      if (!page) return fail(res, 404, 'the companion has no record of this page');
      // Which register the round is written in, and whether it ends with a
      // wrap-up: on a confirmed artifact the draft's files are the bots' to
      // edit and the round asks for edits; everywhere else the bots have
      // deny-all file writes, so the round asks for answers and then for one
      // turn that pulls them together.
      const editable = (!!art && art.confirmed) || (!!authoringFor(u) && !!blogOf(u)?.source_path);
      // WHO ANSWERS. On an artifact the bots made, the round goes to the one
      // that did NOT write the file: a draft reviewed by its own author is not
      // a check, it is the same reasoning read twice. The receipt lives on the
      // SOURCE page (store.recordArtifact `drafted_by`) and is joined to this
      // file by its path (workspace.draftedBy). Unknown drafter, a hand-written
      // file, an ordinary web page → '' and the round is @all exactly as before,
      // and a thread the reader addressed to one bot stays that bot's either way.
      let reviewer = '';
      if (art) {
        const srcUrl = page.source && page.source.url ? store.normUrl(String(page.source.url)) : '';
        const src = srcUrl ? store.readPage(srcUrl) : null;
        reviewer = workspace.reviewerFor(workspace.draftedBy(art, src));
      }
      const fan = workspace.reviewFanout(page, { editable, reviewer });
      if (!fan) {
        return fail(res, 400, 'no open comments to send — highlight something and comment first, or reopen a filed thread');
      }
      const counts = { sent: fan.sent, omitted: fan.omitted, total: fan.total,
        reviewer: fan.reviewer };
      // the same guard a typed message gets: over a tunnel the button has no
      // receipt for a second, and the expensive half of a double-click is a
      // whole round of agent time, not the message
      const dedupe = dedupeCheck([store.pageKey(page.url), store.PAGE_CHAT, me.handle, fan.preamble]);
      if (dedupe.hit) return ok(res, { msg: dedupe.hit, deduped: true, ...counts, queued: 0, threads: [] });
      const msg = store.appendMsg(page, store.PAGE_CHAT, { author: me.handle, text: fan.preamble });
      dedupe.remember(msg);
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      // The preamble is routed @all whatever the comments say (summon's
      // forceAll) and carries this page's text; the per-thread turns do not
      // need to carry it again — the artifact banner, the snapshot path and the
      // write rules ride EVERY turn on these pages already (chat.envelope).
      const head = await summon(page, store.PAGE_CHAT, fan.preamble,
        { forceAll: true, articleText: data.article_text, articleChanged: !!data.article_changed }, me);
      // Refused (agents off, a guest's budget, an unconfirmed root): the review
      // is kept and NOTHING is queued. Queueing twenty per-thread turns behind a
      // refusal would be twenty identical error lines in twenty threads.
      if (!head.queued) return ok(res, { msg, ...counts, ...head, queued: 0, threads: [] });
      const threads = [];
      for (const t of fan.turns) {
        // exactly the queueing a tagged reply in that thread gets — the target
        // IS the thread — with the thread's own quote and conversation clipped
        // to round size (workspace.reviewFanout) rather than rebuilt here
        const s = await summon(page, t.thread_id, t.text, { quote: t.quote, history: t.history }, me);
        if (s.queued) threads.push(t.thread_id);
      }
      // …and, on a page nobody can edit, one last turn into page chat that adds
      // the answers up. It is queued LAST and that is all it takes to make it
      // run last: a page's turns are one FIFO lane (see "parallel turns"), so
      // it cannot overtake the comments it is summarising. Like the preamble it
      // is a real, visible message — a turn the reader cannot see asking for
      // something is a bot talking to itself.
      let wrapped = false;
      if (fan.wrapUp && threads.length) {
        // RE-READ before writing, as /run does: every `await summon` above
        // gave the turns room to run, and a bot's answer that landed in the
        // meantime is in the file, not in this copy — saving this copy would
        // have erased it
        const fresh = store.readPage(page.url) || page;
        store.appendMsg(fresh, store.PAGE_CHAT, { author: me.handle, text: fan.wrapUp });
        store.savePage(fresh);
        broadcast({ type: 'page', url: fresh.url });
        wrapped = !!(await summon(fresh, store.PAGE_CHAT, fan.wrapUp, { forceAll: true }, me)).queued;
      }
      // …and the round itself, as a thing with a length and a position in it.
      // Started here rather than on the first turn boundary because THIS is
      // where the queue is known: the strip can say "0 of 12" while the
      // preamble is still going out. The wrap-up is counted (it is a step the
      // reader is waiting on); a wrap-up that was never queued is not, or the
      // strip would spin for a turn that is never coming.
      if (threads.length) startRound(page.url, store.readPage(page.url) || page, threads, { wrap: wrapped });
      // `queued` is the number of TURNS this round put in the queue — the
      // preamble, one per thread, and the wrap-up where there is one — and
      // `threads` names the threads they are addressed to, which is what lets
      // the drawer spin the right cards.
      ok(res, { msg, ...counts, queued: threads.length + 1 + (wrapped ? 1 : 0), threads });
    });
  }

  // model picker: what the bots are running on, and what they could run on.
  // Both are null until the bridge has started and spoken — the extension
  // renders that as "unknown yet", never as an empty list.
  if (req.method === 'GET' && url === '/models') {
    return ok(res, { ...modelsPayload(), bridge: bridgeState() });
  }

  // --- API keys: written from this machine, never read back --------------
  // Stricter than owner-only. The remote owner is still the owner, but a key
  // typed into a phone would cross the tunnel, and there is no reason for it
  // ever to: keys are configured where the CLIs they pay for actually run.
  // isLocalDirect is the same three-part test the whole owner model rests on.
  // Accounts: which sign-in each bot uses, picked per bot from the drawer's
  // model menu. Owner only — emails are personal and the choice decides whose
  // subscription is spent. A change reaches the next bot that starts; idle
  // ones are stopped now so that is the next turn (applyKeyChange's rule).
  if (url === '/accounts' || url === '/account') {
    if (!hosted.isOwner(req)) {
      req.resume();
      return fail(res, 403, 'accounts are the owner\'s to see and change');
    }
    if (req.method === 'GET' && url === '/accounts') {
      try {
        return ok(res, { accounts: Object.fromEntries(profiles.AGENTS.map(a => [a, profiles.accountsFor(a)])) });
      } catch (e) { return fail(res, 500, String(e.message || e)); }
    }
    if (req.method === 'POST' && url === '/account') {
      return readBody(req, res, data => {
        const agent = String((data || {}).agent || ''); const id = String((data || {}).id || '');
        let r;
        try { r = profiles.setAccount(agent, id); } catch (e) { return fail(res, 500, String(e.message || e)); }
        if (!r.ok) return fail(res, 400, r.error);
        const applies = r.changed ? applyKeyChange().applies : 'now';
        return ok(res, { changed: r.changed, applies, accounts: profiles.accountsFor(agent) });
      });
    }
    req.resume();
    return fail(res, 405, 'GET /accounts or POST /account');
  }
  // THE LIBRARY NOTE COMMAND'S ONE DOOR: `botference library-note` (library-note-cli.mjs) asks here, so the companion is the only writer of a book's notes and the note
  // lands in the store the owner is looking at. This machine only, as the owner: isLocalDirect (shared/local.mjs: a loopback Host, no proxy header, a loopback peer: the
  // test the keys and profiles routes use) AND hosted.isOwner; a request through the tunnel carries proxy headers and is never local, and a browser (which always sends
  // an Origin on a POST) is refused too, so a web page cannot aim at it. The work is synchronous (library-note.mjs add: place, then read, check, add and save with no await).
  if (url === '/library-note') {
    if (!isLocalDirect(req) || !hosted.isOwner(req) || req.headers.origin) {
      req.resume();
      return fail(res, 403, 'the library note command is for this machine only');
    }
    if (req.method !== 'POST') { req.resume(); return fail(res, 405, 'POST /library-note'); }
    return readBody(req, res, data => {
      const d = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      const OPS = { find: ['words'], add: ['book', 'quote', 'note', 'page', 'chapter'], 'add-book': ['title', 'author', 'year', 'isbn'], list: ['book'] };
      const names = OPS[d.op];
      if (!names) return fail(res, 400, 'op is find, add, add-book or list');
      const v = {};
      for (const [k, x] of Object.entries(d)) {
        if (k === 'op') continue;
        if (!names.includes(k)) return fail(res, 400, `${d.op} does not take "${k.slice(0, 20)}"`);
        if (typeof x === 'number' && Number.isFinite(x)) v[k] = String(x);
        else if (typeof x === 'string' && x.length <= 200_000) v[k] = x;
        else return fail(res, 400, `"${k}" must be text`);
      }
      let r;
      try {
        if (d.op === 'find') { if (!String(v.words || '').trim()) return fail(res, 400, 'find needs some words'); r = { ok: true, books: libraryNote.find(v.words) }; }
        else if (d.op === 'add') r = libraryNote.add(v);
        else if (d.op === 'add-book') r = libraryNote.addBook(v);
        else r = libraryNote.list(v.book);
      } catch (e) { return fail(res, 500, String((e && e.message) || e).slice(0, 160)); }
      // open drawers and the Hub show it without a reload (the broadcast a thread added by a reply makes)
      if (r && r.ok && !r.duplicate && !r.existing && (d.op === 'add' || d.op === 'add-book')) {
        const page = store.readPageByKey(r.key);
        if (page) broadcast({ type: 'page', url: page.url });
      }
      return ok(res, { ...r, store: store.DIR });
    }, 400_000);
  }
  // Profiles: which accounts and history the bots run under, machine-wide.
  // This machine only, like the keys below: a switch changes whose
  // subscription every bot spends and whose history every tab shows.
  if (url === '/profiles' || url === '/profile') {
    if (!isLocalDirect(req)) {
      req.resume();
      return fail(res, 403, 'profiles can only be viewed or switched from this machine');
    }
    if (req.method === 'GET' && url === '/profiles') {
      try {
        return ok(res, { active: PROFILE ? PROFILE.name : null, profiles: profiles.profilesWithAccounts() });
      } catch (e) { return fail(res, 500, String(e.message || e)); }
    }
    if (req.method === 'POST' && url === '/profile') {
      return readBody(req, res, data => {
        if (!NO_AGENTS && chat && totalQueue() > 0) {
          return fail(res, 409, 'a bot turn is running or queued; switch when it has finished');
        }
        let r;
        try { r = profiles.setActive(String((data || {}).name || '')); } catch (e) { return fail(res, 500, String(e.message || e)); }
        if (!r.ok) return fail(res, 400, r.error);
        if (!r.changed) return ok(res, { active: r.name, changed: false });
        const me = profiles.ownLabel();
        const restarted = profiles.restartServices({ except: me });
        const self = profiles.SERVICE_LABELS.includes(me);
        ok(res, { active: r.name, changed: true, restarted, companion: self ? 'restarting' : 'restart it to apply' });
        // launchd brings a non-zero exit straight back, now under the new profile
        if (self) setTimeout(() => process.exit(75), 300);
        return undefined;
      });
    }
    req.resume();
    return fail(res, 405, 'GET /profiles or POST /profile');
  }
  if (url === '/keys' || url === '/keys/remove' || url === '/key-mode') {
    if (!isLocalDirect(req)) {
      req.resume();
      return fail(res, 403, 'API keys can only be set from this machine');
    }
    if (req.method === 'GET' && url === '/keys') return ok(res, keys.status());
    if (req.method === 'POST' && url === '/keys') {
      return readBody(req, res, data => {
        const r = keys.setKey(data.agent, data.key);
        if (!r.ok) return fail(res, 400, r.error);
        return ok(res, { ...keys.status(), ...applyKeyChange() });
      });
    }
    if (req.method === 'POST' && url === '/keys/remove') {
      return readBody(req, res, data => {
        const r = keys.removeKey(data.agent);
        if (!r.ok) return fail(res, 400, r.error);
        return ok(res, { removed: r.removed, ...keys.status(), ...applyKeyChange() });
      });
    }
    if (req.method === 'POST' && url === '/key-mode') {
      return readBody(req, res, data => {
        const r = keys.setMode(data.agent, data.mode);
        if (!r.ok) return fail(res, 400, r.error);
        return ok(res, { ...keys.status(), ...applyKeyChange() });
      });
    }
    return fail(res, 404, 'not found');
  }
  // --- running a code block ----------------------------------------------
  // A ```python block in any message can be RUN, here, with the reader's own
  // privileges (run.mjs says everything else about that). All three routes are
  // OWNER-only: on a hosted companion the button never renders for a guest and
  // the endpoint refuses them, because this is not "code execution in a shared
  // workspace" — it is the owner's terminal, reached through their own drawer.
  if (url === '/run' || url === '/run-cancel' || url === '/run-figure') {
    if (notOwner(req, res)) return;
    // what the drawer asks before it draws anything: whether the button exists
    // at all on this companion, and how long a run may take
    if (req.method === 'GET' && url === '/run') {
      return ok(res, {
        enabled: runEnabled(), timeout_ms: run.timeoutMs(), python: run.pythonBin(),
      });
    }
    if (req.method === 'GET' && url === '/run-figure') return runFigure(req, res);
    if (req.method === 'POST' && url === '/run') return startRun(req, res);
    if (req.method === 'POST' && url === '/run-cancel') return cancelRun(req, res);
    return fail(res, 404, 'not found');
  }

  if (req.method === 'GET' && url === '/index') {
    // (a put-away item says so, in the same one field's words, so the extension's pages list can leave it out; the map still has it, for restoring its marks)
    const away = hubLibrary.putAwayKeys();
    return res.writeHead(200, JSON_HEAD).end(JSON.stringify(Object.fromEntries(Object.entries(visibleIndex(req)).map(([k, e]) => [k, away.has(k) ? { ...e, shelf: PUT_AWAY } : e]))));
  }
  // --- the shared reading place of a saved book (hub-library.mjs: ONE place, read and written by the Hub and by the extension's book reader) ---
  // Owner-only: it is the reader's own position. GET → { place: {section, offset, frac, label, at} | null }; POST { url, section, frac } (the extension's
  // unit is the fraction down the chapter; the computer works out the Hub's offset and stamps the write time itself).
  if (req.method === 'GET' && url === '/library-place') {
    if (notOwner(req, res)) return;
    const u = queryUrl(req.url);
    if (!u) return fail(res, 400, 'url required');
    const r = hubLibrary.getPlace(store.pageKey(u));
    return r && r.code ? fail(res, 404, 'unknown page') : ok(res, { place: r });
  }
  if (req.method === 'POST' && url === '/library-place') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const r = hubLibrary.setPlace(store.pageKey(String(data.url)), { section: data.section, frac: data.frac });
      return r.code ? fail(res, r.code === 'unknown' ? 404 : 400, r.code) : ok(res, { place: r.place });
    });
  }
  if (req.method === 'GET' && url === '/page') {
    const u = queryUrl(req.url);
    if (!u) return fail(res, 400, 'url required');
    // a project artifact's mirror of a council chat is brought level with the
    // session file first, if the council has written since it was last read
    // (the gate refuses a guest here already; this route says it for itself too)
    const named = store.readPage(u);
    if (named && !mayRead(named, hosted.isOwner(req))) return fail(res, 404, 'unknown page');
    const page = freshenMirror(named);
    // A PUBLISHED POST'S NOTE IS THE SOURCE OF TRUTH for its text: opening the page brings a comment level with its note when the note was
    // changed outside the plugin and the comment was not (blyg-run syncPage; checked here, at open, never by a watcher or a timer)
    if (page && hosted.isOwner(req)) { try { blygPublish.syncPage({ page }); } catch (e) { console.warn(`[blyg-sync] ${String((e && e.message) || e).slice(0, 120)}`); } }
    // auto-threads written in markdown before the diff spoke the page's words
    // (collateral.renderAnchors): given their rendered form, once, on a page
    // whose source is markdown
    if (page && renderableSource(u) && collateral.renderAnchors(page)) store.savePage(page);
    // …minus the transcripts of the chats that have been SET ASIDE here. The
    // drawer needs to know how many there are and what they were called (that
    // is what puts the "archive ▾" chooser on the dock and fills it); it has no
    // use for ten past conversations on every page load, and a record that
    // shipped them would grow without bound in the one response every tab
    // fetches most often. The messages are one POST /page-chat-open away.
    // `turns` rides along (turnsFor): the record says what was said, this says
    // which of its chats a bot is answering right now
    const turns = turnsFor(u);
    // …and, on a book, what the companion holds of its text (`snapshot`: size,
    // time and the sender's own `sig`): the reader asks it on opening the book
    // so that a book already saved is not sent again (content.js saveBook)
    // …and the same for a paper (kind pdf), with the page numbers it holds a
    // picture of, so the viewer sends only the pages that are missing
    const kindNow = page ? store.kindOf(page) : '';
    const held = kindNow === 'book' || kindNow === 'pdf' ? store.snapshotInfo(store.pageKey(page.url)) : null;
    const pics = kindNow === 'pdf' ? store.pageImagesOf(store.pageKey(page.url)) : null;
    // a paper whose source was asked for but not fetched yet is picked up when it is opened (only when the owner set it to fetch on its own)
    if (kindNow === 'pdf' && paperSourcePolicy() === 'auto' && store.sourceStateOf(page) === 'wanted') paperQueue.enqueue(page.url);
    // …and, on a book, whether the companion keeps the cover its reader sent (content.js saveOpened sends one when it does not)
    const hasCover = kindNow === 'book' ? hubCovers.hasOwn(store.pageKey(page.url)) : null;
    const extra = { ...(held ? { snapshot: held } : {}), ...(pics ? { pictures: pics } : {}), ...(hasCover !== null ? { cover: hasCover } : {}) };
    return page
      ? sendJson(res, store.chatArchiveOf(page).length
        ? { ...page, chat_archive: store.chatArchiveSummary(page), turns, ...extra }
        : { ...page, turns, ...extra })
      : ok(res, { page: null, turns });
  }
  if (req.method === 'GET' && url === '/events') {
    sseOpen(res);
    res.write(`data: ${JSON.stringify({ type: 'hello' })}\n\n`);
    standingOf.set(res, standingFor(req));
    sseClients.add(res);
    // a connected tab is what buys a session watcher; the last one to leave
    // closes them (syncWatchers)
    syncWatchers();
    req.on('close', () => { sseClients.delete(res); syncWatchers(); });
    return;
  }
  // --- the article itself, for a reader who never visited the page -------
  // The extension posts a snapshot of the prose; the companion sanitizes it
  // (sanitize.mjs) and keeps the latest one. Owner-only: a snapshot is what
  // everyone else then READS, so a guest must not be able to rewrite the
  // article under the owner's highlights.
  if (req.method === 'POST' && url === '/snapshot') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const page = store.readPage(data.url);
      if (!page) return fail(res, 404, 'unknown page');
      // a book's snapshot is its whole text: it has its own, larger, limit (the sender's own cap sits under it)
      const { html, dropped, tooBig } = sanitizeArticle(String(data.html || ''), store.kindOf(page) === 'book' ? { max: BOOK_SNAPSHOT_MAX } : {});
      if (tooBig) return ok(res, { stored: false, reason: 'article too large to snapshot' });
      const isPaper = store.kindOf(page) === 'pdf';
      // A PDF that was opened and has no words at all is a scan: nothing to
      // snapshot, but the record says so (and what the file is called says
      // which arXiv paper it is) so agents know there are pictures only
      if (!html.trim()) {
        const noted = isPaper && Number(data.pages) > 0
          ? notePaperSaved(data.url, { html: '', pages: data.pages, meta: String(data.meta || '').slice(0, 2000) }) : null;
        return ok(res, { stored: false, reason: 'nothing readable to snapshot', ...(noted ? { paper: noted } : {}) });
      }
      // A book's snapshot names its figures by their bare file names
      // (`[figure fig-<hash>.png: …`); the folder they live in is the page's
      // own, so it is added here, relative to the snapshots folder: a path the
      // agent can follow and nothing that says whose machine it is.
      const key = store.pageKey(data.url);
      const kept = html.replace(/\[figure (fig-[0-9a-f]{12}\.(?:png|jpg|gif|webp))/g, `[figure ${key}-figs/$1`);
      store.saveSnapshot(data.url, kept, typeof data.sig === 'string' ? data.sig : '');
      backOnMachine(data.url);
      // a paper: text or scan, its arXiv id and DOI, and its source asked for (paper-source.mjs notePaperSaved)
      const paper = isPaper ? notePaperSaved(data.url, { html: kept, pages: data.pages, meta: String(data.meta || '').slice(0, 2000) }) : null;
      if (paper && paper.source === 'wanted' && paperSourcePolicy() === 'auto') paperQueue.enqueue(data.url);
      broadcast({ type: 'page', url: page.url });
      return ok(res, { stored: true, bytes: Buffer.byteLength(kept), dropped, ...(paper ? { paper } : {}) });
    }, SNAPSHOT_BODY_MAX);
  }
  // --- a picture that is inside a book ----------------------------------------
  // The EPUB reader posts each figure the book carries, once, as it saves the
  // book (a page image is the PDF's version of the same thing). Owner-only for
  // the same reason; the type is sniffed from the bytes and the limits are the
  // store's (BOOK_FIGURE_*), so nothing the sender claims widens them.
  if (req.method === 'POST' && url === '/book-figure') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const page = store.readPage(data.url);
      if (!page) return fail(res, 404, 'unknown page');
      if (store.kindOf(page) !== 'book') return fail(res, 400, 'only a book has figures');
      const raw = String(data.data || '').replace(/^data:image\/(?:png|jpe?g|gif|webp);base64,/, '');
      let buf;
      try { buf = Buffer.from(raw, 'base64'); } catch { buf = Buffer.alloc(0); }
      if (!buf.length) return fail(res, 400, 'image data required');
      const r = store.saveBookFigure(data.url, buf, String(data.name || ''));
      if (r.ok && r.stored) backOnMachine(data.url);
      if (!r.ok) return ok(res, { stored: false, reason: r.reason });
      return ok(res, { stored: r.stored, name: r.name, bytes: buf.length });
    });
  }
  // --- a book's own cover picture ----------------------------------------------
  // The EPUB reader holds the file's bytes, so it sends the cover the book declares, once, with the save: a book added from anywhere
  // has its cover without the file being copied to this machine. Owner-only, like the figures. The bytes are judged here again
  // (library-cover.mjs `put`): the record must be a saved book, the type is sniffed from the bytes (never SVG), the size is capped.
  // Whether it reaches the public shelf is still the owner's mark on the item (hub-library.mjs `cover`), not this route's business.
  if (req.method === 'POST' && url === '/book-cover') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const page = store.readPage(data.url);
      if (!page) return fail(res, 404, 'unknown page');
      if (store.kindOf(page) !== 'book') return fail(res, 400, 'only a book has a cover');
      const raw = String(data.data || '').replace(/^data:image\/(?:png|jpe?g|gif|webp);base64,/, '');
      const buf = Buffer.from(raw, 'base64');
      if (!buf.length) return fail(res, 400, 'image data required');
      const r = hubCovers.put(store.pageKey(page.url), buf);
      return ok(res, r.ok ? { stored: r.stored } : { stored: false, reason: r.reason });
    });
  }
  // --- a picture of one page, for the half of a document that is not text ---
  // The snapshot carries the WORDS of a page and a figure is not words: a
  // reader who highlights a caption and asks what the plot shows was, until
  // now, asking the one question nothing on this machine could answer. The
  // viewer renders the page it is already drawing and posts the picture here;
  // the envelope names the file and both CLIs open it (chat.mjs `figure`).
  //
  // Owner-only, for the same reason the snapshot is: this writes into the
  // reader's own archive, under the reader's own page. Capped, and content
  // keyed in the store — the same page rendered twice writes nothing.
  if (req.method === 'POST' && url === '/page-image') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const n = Math.floor(Number(data.page) || 0);
      if (!(n > 0)) return fail(res, 400, 'page required');
      const page = store.readPage(data.url);
      if (!page) return fail(res, 404, 'unknown page');
      // a data: url or bare base64, whichever the caller found easier —
      // canvas.toDataURL gives the first
      const raw = String(data.data || '').replace(/^data:image\/(?:png|jpe?g);base64,/, '');
      let buf;
      try { buf = Buffer.from(raw, 'base64'); } catch { buf = Buffer.alloc(0); }
      if (!buf.length) return fail(res, 400, 'image data required');
      if (buf.length > PAGE_IMAGE_MAX) {
        return ok(res, { stored: false, page: n, reason: 'page image too large' });
      }
      // it must BE an image: this file is handed to an agent to look at, and a
      // name ending in .png is not evidence of anything
      const ext = pngLike(buf) ? 'png' : (jpegLike(buf) ? 'jpg' : '');
      if (!ext) return fail(res, 400, 'not a PNG or JPEG');
      const r = store.savePageImage(data.url, n, buf, ext);
      if (r && r.stored) backOnMachine(data.url);
      return ok(res, {
        stored: r.stored, unchanged: r.unchanged, page: n,
        bytes: buf.length, path: r.file, ...(r.reason ? { reason: r.reason } : {}),
      });
    });
  }
  // ---- a file the bots made ------------------------------------------------
  //
  // THE REPORT. A bot on an ordinary web page made two plots, saved them under
  // `work/artifacts/`, and linked them the way the council web UI does —
  // `[1. the tail](/files/work/artifacts/thin-tail.svg)`. In the drawer that
  // relative link resolved against the ARTICLE's own origin (404), this
  // companion had no `/files/` route at all, and it was a plain link rather
  // than a picture. The reader saw nothing, and the bot had no way to know.
  //
  // So the companion answers `/files/` too, by exactly the rule the council
  // server uses (workspace.filesPaths): three top folders and no others, every
  // segment refused if it is empty or begins with a dot, checked AFTER
  // decoding, and resolved against this workspace first and then every council
  // root the reader has already been asked about — because a project artifact
  // page's files live under the root that page belongs to.
  //
  // OWNER-ONLY. This serves bytes off the owner's disk; a guest in hosted mode
  // gets nothing from it, and nothing on the page can be made to widen it.
  // `as=json` answers with a data: url instead, which is how the drawer gets a
  // picture into somebody else's page — the same trick /run-figure uses, and
  // for the same reason: only the background worker holds the credentials.
  if (req.method === 'GET' && url.startsWith('/files/')) {
    if (notOwner(req, res)) return;
    const rel = url.slice('/files/'.length);
    // a blog or book turn's scratch file first (`/files/site-artifacts/<key>/…`,
    // scratch.scratchFilesPath — the key matched against confirmed sites only),
    // then the workspace's own three top folders
    const hit = scratch.scratchFilesPath(rel) || workspace.filesPaths(rel)[0];
    if (!hit) return fail(res, 403, 'no such file under work/, projects/, sites/ or a site\u2019s scratch folder');
    const q = new URLSearchParams(String(req.url || '').split('?')[1] || '');
    return fs.readFile(hit, (err, buf) => {
      if (err) return fail(res, 404, 'no such file');
      const mime = workspace.fileMime(hit);
      if (q.get('as') === 'json') {
        return ok(res, { mime, name: path.basename(hit), bytes: buf.length,
          data_url: `data:${mime};base64,${buf.toString('base64')}` });
      }
      res.writeHead(200, storedFileHead(mime)).end(buf);
    });
  }
  // the article view's two scripts: the extension's own anchoring code (so the
  // phone anchors exactly as the Mac does) and the reader UI
  if (req.method === 'GET' && url.startsWith('/assets/')) {
    const name = url.slice('/assets/'.length);
    const file = ASSETS[name];
    if (!file) return fail(res, 404, 'not found');
    return fs.readFile(file, (err, buf) => {
      if (err) return fail(res, 404, 'not found');
      res.writeHead(200, {
        'content-type': 'application/javascript; charset=utf-8',
        'cache-control': 'no-cache',
      }).end(buf);
    });
  }
  if (req.method === 'GET' && url.startsWith('/a/')) {
    const key = url.slice(3);
    const page = store.readPageByKey(key);
    if (!page || !mayRead(page, hosted.isOwner(req))) return fail(res, 404, 'unknown page');
    const me = hosted.identity(req);
    const nonce = crypto.randomBytes(16).toString('base64');
    const hubInfo = hubInfoOf(page, { following, locale: followingMod.localeOf(req.headers['accept-language']) });
    // the Hub's own pages (a followed post's text) may wear the owner's theme; no other article does
    const theme = hubInfo ? themeNow() : { state: 'none', reason: '' };
    const html = articleView({
      page, key, me, snapshot: store.readSnapshot(key), info: store.snapshotInfo(key), nonce,
      hub: hubInfo, themeHref: theme.state === 'ok' ? '/hub/theme/hub.css' : '',
    });
    // Belt and braces over the sanitizer: even if something got through, this
    // page can run no script it did not itself nonce, load no stylesheet, and
    // reach no other origin. Images are the one remote thing allowed — an
    // article without them reads poorly — and only over https.
    return res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-security-policy': [
        "default-src 'none'",
        `script-src 'nonce-${nonce}'`,
        `style-src 'nonce-${nonce}'${theme.state === 'ok' ? " 'self'" : ''}`,
        ...(theme.state === 'ok' ? ["font-src 'self'"] : []),
        // 'self' is the companion's own /run-figure — a plot made by a code
        // block, served from this origin under the same owner-only gate
        "img-src 'self' https: data:",
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        "frame-ancestors 'none'",
      ].join('; '),
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
    }).end(html);
  }

  if (req.method === 'GET' && url === '/test-page') {
    return fs.readFile(path.join(PLUGIN, 'test', 'fixtures', 'article.html'), (err, buf) => {
      if (err) return fail(res, 404, 'fixture missing');
      // a fixed fixture for the extension's tests, no script of its own: nothing may run on it (its styles and images are left to load,
      // so the extension's own drawer, injected into it, looks as it does elsewhere)
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "script-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'" }).end(buf);
    });
  }

  if (req.method === 'POST' && url === '/page') {
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      { const known = store.readPage(data.url); if (known && !mayRead(known, hosted.isOwner(req))) return fail(res, 404, 'unknown page'); }
      const page = store.upsertPage(data);
      // the served title is what blog.blogPageFor checks a local site's page
      // against, so a visit that brought a new one answers afresh
      blogCache.delete(String(data.url)); blogCache.delete(page.url);
      // an extension that reads a page's Blygger links sends them here: the
      // check starts now, so the first highlight rarely has to wait for it
      if (data.blyg_hints !== undefined && blygMay(req) && !blygSkips(page.url)) blygAsk(page.url, data.blyg_hints);
      broadcast({ type: 'page', url: page.url });
      sendJson(res, page);
    });
  }
  // Is the exported note a RESPONSE to this page (note-quotes.RESPONSE_MODES)?
  // One field on the page record, export_response; the export writes
  // blyg_stub_of from it. Absent means not a response, so it is removed
  // rather than stored as the default.
  if (req.method === 'POST' && url === '/export-response') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      if (!RESPONSE_MODES.includes(data.response)) {
        return fail(res, 400, `response must be one of ${RESPONSE_MODES.join(', ')}`);
      }
      if (data.response === 'response' && !canRespond(page)) {
        return fail(res, 400, 'only a web page can be responded to (a PDF on this computer, a file or the library has no address to name)');
      }
      // …and, on a Blygger post, the version current as it is marked: the
      // version the response answers when the reader's own records name none
      // (note-quotes.readVersion)
      // the choice is stored either way: once made, it is the reader's, and a
      // default derived from the page no longer applies (note-quotes.responseOf)
      page.export_response = data.response;
      if (data.response === 'response' && page.blyg && page.blyg.status === 'blyg' && page.blyg.item) {
        page.export_response_version = page.blyg.item.version;
      } else delete page.export_response_version;
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      ok(res, { response: data.response });
    });
  }
  // A gap's block in the drawer: the reader's actions on one agent-written
  // passage inside their own message (tkgaps.GAP_MODES; gapMove refuses a
  // move its table does not allow, and so does this route, with a 409).
  //   refill  — ask again: pending, then a new fill (or a failure) in place
  //   edit    — change the text by hand: still disclosed as the agent's draft
  //   adopt   — "this is now my text": the reader's own prose, no disclosure
  //   remove  — take the gap out
  // The owner's only, on a message the owner typed.
  if (req.method === 'POST' && url === '/gap') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      const target = data.thread_id || store.PAGE_CHAT;
      const msg = findMsg(page, target, data.ts);
      const gap = msg && (msg.gaps || []).find(g => g.id === data.gap_id);
      if (!gap) return fail(res, 404, 'no such gap');
      const to = { refill: 'pending', edit: 'edited-by-reader', adopt: 'adopted-by-reader', remove: 'removed' }[data.action];
      if (!to) return fail(res, 400, 'action must be refill, edit, adopt or remove');
      if (!canGapMove(gap, to)) return fail(res, 409, `a ${gap.mode} gap cannot be ${data.action === 'refill' ? 'filled again' : data.action + 'ed'}`);
      const text = String(data.text == null ? '' : data.text).slice(0, GAP_LIMITS.outputChars);
      if (to === 'edited-by-reader' && !text.trim()) return fail(res, 400, 'an edit needs text');
      gapMove(gap, to, { text });
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      if (to === 'pending') startGaps(page, target, msg, [gap.id]);
      ok(res, { gap });
    });
  }
  // Is this page a Blygger post? The drawer asks once when it opens on a page;
  // the answer (blyg.detect's, without the post's words) also lands on the
  // page record if there is one. `status: 'checking'` means it is still being
  // asked after BLYG_ASK_WAIT_MS; the page broadcast says when it lands.
  // The owner's only: it makes the companion fetch from the web.
  if (req.method === 'POST' && url === '/blyg') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      if (!data.url) return fail(res, 400, 'url required');
      if (blygSkips(data.url)) return ok(res, { status: 'not-a-blyg', reason: 'not a web page' });
      const r = await blygMod.settleWithin(blygAsk(data.url, data.hints), BLYG_ASK_WAIT_MS);
      if (!r) return ok(res, { status: 'checking' });
      const { status, reason, site, item } = r;
      ok(res, { status, ...(reason ? { reason } : {}), ...(site ? { site } : {}), ...(item ? { item } : {}) });
    });
  }
  // A PASSAGE ON A BLYG'S HOME FEED (or a post quoted inside a post there) belongs to the post it sits in, when that can be VERIFIED:
  // the page's markup names a post (untrusted), the companion reads that post's item document from its blyg through the guarded
  // fetches and checks the passage is its text (blyg.verifyShown). Then the post's own page record is made or found (its text from
  // the item document when nothing is held yet), its answer is the verified one, and the extension files the thread there, as on
  // the post's own page. Anything less is `unverified` and the extension does what it always did. Owner only; checks off → unverified.
  if (req.method === 'POST' && url === '/blyg/bind') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      const b = await bindVerified(data);
      if (b.verdict !== 'verified') return ok(res, { verdict: 'unverified', reason: b.reason });
      return ok(res, { verdict: 'verified', url: b.url, origin: b.origin, id: b.id, version: b.version });
    });
  }
  // THE DOCUMENT'S RUNNING NOTE, for the Discuss panel (library-notes.mjs, the Hub's `library-notes` route over the extension's own authentication): what the notes are now, and, with
  // `add` ('on' | 'off') the remembered choice the Hub uses too, with `title` the note's title. Owner only; a book or a paper only (an ordinary web page: 404).
  if (req.method === 'POST' && url === '/doc-notes') {
    return readBody(req, res, async data => {
      if (notOwner(req, res)) return;
      const page = data.url ? store.readPage(String(data.url)) : null;
      const key = page ? store.pageKey(page.url) : '';
      if (!page || !hubLibrary.has(key)) return fail(res, 404, 'not a saved book or paper');
      if (data.add !== undefined) { const r = hubLibraryNotes.setAdd(key, String(data.add)); if (r.code) return fail(res, 400, r.code); }
      if (data.title !== undefined) { const r = await hubLibraryNotes.setTitle(key, String(data.title)); if (!r.ok) return fail(res, 400, r.say || r.code); }
      return ok(res, { notes: hubLibraryNotes.status(key) });
    });
  }
  if (req.method === 'POST' && url === '/thread') {
    return readBody(req, res, async data => {
      const text = String((data.msg && data.msg.text) || '');
      if (draftCommandOnly && !/^\/draft-blog(?:\s|$)/i.test(text.trim())) return fail(res, 400, '/draft-blog command required');
      if (!data.url) return fail(res, 400, 'url required');
      if (!data.quote) return fail(res, 400, 'quote required');
      // A STRUCK PASSAGE IS ALREADY A STATEMENT. Adobe's strikeout with no
      // popup means "delete this", and requiring a sentence to say so again
      // would make the quicker of the two tools the slower one. Every other
      // thread still needs words: an empty highlight says nothing at all.
      const mark = store.cleanMark(data.mark);
      if (!text.trim() && mark !== 'strike') return fail(res, 400, 'empty comment');
      const me = authorOf(req, res);
      if (!me) return;
      // a brand-new thread has no history to be sticky about: its address is
      // whatever this first comment tagged, or the pill the composer sent
      const isDraft = /^\/draft-blog(?:\s|$)/i.test(text.trim());
      if (isDraft && notOwner(req, res)) return;
      if (isDraft && NO_AGENTS) return fail(res, 409, AGENTS_OFF_REASON);
      let draft = null;
      let route = addressOf('new', text, data.route, []);
      const docxDigest = docxDigestOf(res, data, text, route);
      if (docxDigest === null) return; // 413: nothing is saved, nothing is queued
      // Is the page a Blygger post? The FIRST highlight on a page already says
      // which post and version it quoted: it waits (a few seconds at most) for
      // the page's answer, and is stamped 'checking' — filled in when the
      // answer lands — only if that is not enough. Asked before the page is
      // read, so the record saved below is the one the answer was applied to.
      const blygAnswer = await blygFor(req, data.url, data.blyg_hints);
      // a highlight can arrive before any /page upsert (fresh tab, fast hands)
      const page = store.readPage(data.url) || store.upsertPage(data);
      if (!mayRead(page, hosted.isOwner(req))) return fail(res, 404, 'unknown page');
      blygOnto(page, blygAnswer);
      // same person, same words, same highlight, seconds apart: one comment
      // …and the mark is part of what makes it the same comment: striking a
      // passage you had already highlighted is a second, different act
      const dedupe = dedupeCheck([store.pageKey(page.url), 'thread', me.handle, data.quote, text.trim(), mark]);
      if (dedupe.hit) return ok(res, { thread: dedupe.hit, deduped: true });
      if (isDraft) {
        try { draft = prepareDraft(text, page); }
        catch (e) { return fail(res, 400, e.message); }
        route = `@${draft.agent}`;
      }
      const thread = store.addThread(page, {
        quote: data.quote, prefix: data.prefix, suffix: data.suffix, mark,
        // documents with pages (a web PDF) say which one the passage came off;
        // everything else omits it and nothing downstream requires it
        text, author: me.handle, index: data.index, page_number: data.page,
        // …and where it is on a document that has no pages: the heading above
        // it, and which copy of the words it is where the words repeat. Both
        // soft, both omitted by every client that does not send them.
        section: data.section, ordinal: data.ordinal, occurrences: data.occurrences,
        // a book's chapter: its number in reading order and its spine document
        chapter_no: data.chapter_no, chapter_href: data.chapter_href,
        // stamped so the next untagged reply here knows who is being talked to
        route,
      });
      blygMark(thread, blygAnswer, data.quote);
      markTyped(req, thread.msgs && thread.msgs[0]);
      const threadGaps = attachGaps(req, thread.msgs && thread.msgs[0]);
      dedupe.remember(thread);
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      const filledGaps = startGaps(page, thread.id, thread.msgs && thread.msgs[0], threadGaps);
      // A COMMENT ON A SAVED BOOK OR PAPER, with "Add to my notes" ticked in the Discuss panel: ALSO the owner's running note on this document, the very one the Hub's
      // Library feeds (library-notes.mjs append: the same entry, the same citation, only the owner's words and a /tk passage, never an agent's reply; once per thread id,
      // so a thread both places send is one entry). Owner only; an ordinary web page never.
      if (data.notes === true && hosted.isOwner(req) && hubLibrary.has(store.pageKey(page.url))) {
        const docKey = store.pageKey(page.url);
        Promise.resolve(filledGaps).then(() => hubLibraryNotes.append(docKey, thread.id)).catch(e => console.warn(`[doc-notes] ${String((e && e.message) || e).slice(0, 120)}`));
      }
      // a new mark on the document is a new line in the log — and the SECOND
      // one on a page is what brings the log into being at all
      noteDecisions(page);
      if (draft) return ok(res, { thread, ...await submitDraft(page, thread.id, draft, me) });
      ok(res, { thread, ...await summon(page, thread.id, text, { ...contextExtras(data, docxDigest), routeHint: route }, me) });
    });
  }
  // --- the unified comment store ----------------------------------------
  // A review page has its own margin, and a visitor without the extension
  // writes into it. Those comments used to stop there: a line in a JSON file
  // beside the document, invisible to the owner's drawer, to the bots, to send
  // review and to the export. This is the door they come through instead.
  //
  // WHO MAY KNOCK. The loopback, and only the loopback — the same three-part
  // test the API keys stand behind. This endpoint names its own author, which
  // is exactly the power a guest must never have; a caller on this machine
  // already owns the files these threads live in, so naming one is no
  // privilege it did not already hold. Over the tunnel it is a flat 403.
  //
  // WHAT IT IS. A projection, not a second write path: one POST carries every
  // review comment on one page, the companion files each under its `origin`
  // and does nothing at all for the ones it has already seen. Idempotent by
  // construction, so the mirror may run as often as it likes.
  if (req.method === 'POST' && url === '/review-comments') {
    if (!isLocalDirect(req)) {
      req.resume();
      return fail(res, 403, 'the review mirror speaks to the companion on the loopback only');
    }
    return readBody(req, res, async data => {
      if (!data.url) return fail(res, 400, 'url required');
      const list = Array.isArray(data.comments) ? data.comments : [];
      if (!list.length) return fail(res, 400, 'comments required');
      let page = store.readPage(data.url)
        || store.upsertPage({ url: data.url, title: data.title, site: data.site });
      const threads = {};
      const refusals = [];
      let created = 0;
      let appended = 0;
      let skipped = 0;
      let changed = false; // something to broadcast
      let dirty = false;   // this copy holds writes the file does not have yet
      for (const c of list) {
        const origin = store.cleanOrigin({ system: 'review', id: c && c.id });
        const author = sanitizeHandle(c && c.author);
        const text = String((c && c.text) || '');
        if (!origin || !author || !text.trim()) { skipped++; continue; }
        const quote = String((c && c.quote) || '').trim();
        let target = null;
        let fresh = false;
        if (!quote) {
          // A comment on the document AS A WHOLE — the review engine's
          // block-level comment, which has no selection to anchor to. Discuss
          // already has the surface for exactly that thought, and it is page
          // chat; inventing an anchorless thread would only mint an orphan.
          target = store.PAGE_CHAT;
          const seen = (page.page_chat || []).some(m => {
            const o = store.originOf(m);
            return o && o.id === origin.id;
          });
          if (!seen) {
            const msg = store.appendMsg(page, target, { author, text, ts: c.ts, origin });
            if (msg) { created++; fresh = true; changed = dirty = true; }
          }
        } else {
          let thread = store.findOrigin(page, 'review', origin.id);
          if (!thread) {
            thread = store.addThread(page, {
              quote, prefix: c.prefix, suffix: c.suffix, text, author,
              ts: c.ts, origin,
            });
            created++;
            fresh = true;
            changed = dirty = true;
          }
          target = thread.id;
          // the visitor's own replies over there, in order, each one landing
          // once: a reply is its author and its timestamp, and the mirror may
          // resend the lot on every keystroke
          for (const r of (Array.isArray(c.replies) ? c.replies : [])) {
            const rAuthor = sanitizeHandle(r && r.author) || author;
            const rText = String((r && r.text) || '');
            const rTs = String((r && r.ts) || '');
            if (!rText.trim() || !rTs) continue;
            if ((thread.msgs || []).some(m => m.ts === rTs && sanitizeHandle(m.author) === rAuthor)) continue;
            store.appendMsg(page, target, { author: rAuthor, text: rText, ts: rTs, origin });
            appended++;
            changed = dirty = true;
          }
          // RESOLVING TRAVELS ONE WAY, AND ONCE. Filed over there is filed
          // here — the person who wrote the comment has said they are done
          // with it. But it is the FILING that crosses, not the state: a
          // reader who reopens the thread here has disagreed, and a mirror
          // that re-applied a months-old `resolved: true` on its next pass
          // would close it again behind them, forever. `origin_filed` is the
          // one bit that remembers we already acted, and it is cleared the
          // moment the review record says the comment is open again — so a
          // genuine re-file over there does file it again.
          if (c.resolved) {
            if (!thread.origin_filed) {
              thread.origin_filed = true;
              store.setThreadStatus(thread, 'resolved', author);
              changed = dirty = true;
            }
          } else if (thread.origin_filed) {
            delete thread.origin_filed;
            changed = dirty = true;
          }
        }
        if (target) threads[origin.id] = target;
        // The bots, when this paper has none of its own. A paper served with
        // `--chat` already answers its margin mentions through its own bridge
        // and its answers already land in the review record; summoning here as
        // well would spend two agents to say one thing twice. Without that
        // bridge the mention would reach nobody at all, so it reaches these.
        // Guests are governed by grants.json exactly as they are everywhere.
        if (fresh && data.summon && target) {
          const me = { handle: author, owner: false };
          // page chat: the review mirror's block comment is somebody else's
          // word on the document, and summons only where it always did — on a
          // confirmed artifact, or when it tags a bot (artifactRoom)
          const routeHint = target === store.PAGE_CHAT
            ? (hasMention(text) ? '' : (artifactRoom(page) ? '@all ' : ''))
            : addressOf(target, text, '', []);
          // the summon awaits, and a turn already queued on this page may
          // land its answer meanwhile: write ours first, and RE-READ after
          // (as /run does), so the next comment is filed into the record as
          // it now stands rather than over the top of that answer
          if (dirty) { store.savePage(page); dirty = false; }
          const r = await summon(page, target, text, { routeHint, addressed: true }, me);
          page = store.readPage(page.url) || page;
          if (r && r.reason) refusals.push({ id: origin.id, reason: r.reason });
        }
      }
      if (dirty) store.savePage(page);
      if (changed) broadcast({ type: 'page', url: page.url });
      ok(res, { url: page.url, threads, created, appended, skipped, refusals });
    });
  }
  // --- the comments that were already in the PDF -------------------------
  // Same door, other system. A manuscript that has been round a supervisor
  // arrives with Acrobat highlights and Preview sticky notes in it: real
  // comments, by real people, with dates — and Discuss used to render that
  // paper and say "No comments yet", which was a lie about the document on
  // screen. The VIEWER reads them (only the viewer has the parsed document and
  // the text layer that says which words a quad covers) and offers them to the
  // reader; accepting posts them here.
  //
  // OWNER-ONLY, and for the same reason /review-comments is loopback-only:
  // this endpoint NAMES ITS OWN AUTHORS. "adril" on an imported thread is the
  // /T field of an annotation, not anybody who signed in, and minting comments
  // under other people's names is exactly the power a guest must never hold.
  //
  // A projection, not a second write path: every annotation is filed under
  // `origin: {system:'pdf-annot', id}` and one already there is left alone, so
  // re-opening the paper (which the reader will do, often) offers nothing and
  // costs nothing. Nothing here summons a bot: an imported comment is somebody
  // else's remark, and the reader decides which of them is worth an agent —
  // the thread is ordinary in every other way, so @claude in a reply works.
  if (req.method === 'POST' && url === '/pdf-annotations') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const list = Array.isArray(data.annots) ? data.annots : [];
      if (!list.length) return fail(res, 400, 'annots required');
      const page = store.readPage(data.url) || store.upsertPage(data);
      const threads = {};
      let created = 0;
      let appended = 0;
      let skipped = 0;
      let changed = false;
      for (const a of list) {
        const origin = store.cleanOrigin({ system: 'pdf-annot', id: a && a.id });
        // an annotation's /T is a person's name as they typed it into
        // Acrobat's preferences ("Angadh Nanjangud"), so it goes through the
        // same handle sanitizer every other author does; an anonymous
        // annotation is filed under the file itself rather than under nobody
        const author = sanitizeHandle((a && a.author) || '') || 'pdf';
        const text = String((a && a.text) || '');
        if (!origin || !text.trim()) { skipped++; continue; }
        const quote = String((a && a.quote) || '').trim();
        let target = null;
        if (!quote) {
          // a sticky note with no words anywhere near it — a note on a blank
          // page, or in a margin beside a figure. Page chat is the surface for
          // a remark about the document; an anchorless thread would be an
          // orphan the moment it was made.
          target = store.PAGE_CHAT;
          const seen = (page.page_chat || []).some(m => {
            const o = store.originOf(m);
            return o && o.id === origin.id;
          });
          if (!seen) {
            if (store.appendMsg(page, target, { author, text, ts: a.ts, origin })) {
              created++;
              changed = true;
            }
          }
        } else {
          let thread = store.findOrigin(page, 'pdf-annot', origin.id);
          if (!thread) {
            thread = store.addThread(page, {
              quote, prefix: a.prefix, suffix: a.suffix, text, author,
              ts: a.ts, origin, index: a.index, page_number: a.page,
              // the file already said what was done to the passage: a
              // StrikeOut (or a Squiggly) comes in struck, and stays struck
              // when the discussion is written back out
              mark: store.markForAnnotKind(a && a.kind),
            });
            created++;
            changed = true;
          }
          target = thread.id;
          // Acrobat's own reply chain (/IRT): each reply is a message under
          // the comment it answers, landing once — its own origin id is what
          // says so, exactly as the review mirror's replies do.
          for (const r of (Array.isArray(a.replies) ? a.replies : [])) {
            const rOrigin = store.cleanOrigin({ system: 'pdf-annot', id: r && r.id });
            const rText = String((r && r.text) || '');
            if (!rOrigin || !rText.trim()) { skipped++; continue; }
            const seen = (thread.msgs || []).some(m => {
              const o = store.originOf(m);
              return o && o.id === rOrigin.id;
            });
            if (seen) continue;
            store.appendMsg(page, target, {
              author: sanitizeHandle((r && r.author) || '') || author,
              text: rText, ts: r.ts, origin: rOrigin,
            });
            appended++;
            changed = true;
          }
        }
        if (target) threads[origin.id] = target;
      }
      if (changed) {
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
      }
      ok(res, { url: page.url, threads, created, appended, skipped });
    });
  }
  if (req.method === 'POST' && url === '/reply') {
    return readBody(req, res, async data => {
      const text = String(data.text || '');
      if (draftCommandOnly && !/^\/draft-blog(?:\s|$)/i.test(text.trim())) return fail(res, 400, '/draft-blog command required');
      if (!text.trim()) return fail(res, 400, 'empty reply');
      const me = authorOf(req, res);
      if (!me) return;
      // a message in the PAGE CHAT is about the page as a whole, so it says
      // which Blygger post the page was when it was written — the first one
      // included, which waits briefly for the page's answer exactly as the
      // first highlight does (see /thread). Asked before the page is read.
      const blygAnswer = (data.thread_id || store.PAGE_CHAT) === store.PAGE_CHAT
        ? await blygFor(req, data.url, data.blyg_hints) : undefined;
      const page = pageOf(req, res, data);
      if (!page) return;
      blygOnto(page, blygAnswer);
      const target = data.thread_id || store.PAGE_CHAT;
      if (projectNetwork.graph.parseLinkIntent(text)) {
        if (notOwner(req, res)) return;
        if (target !== store.PAGE_CHAT && !store.findThread(page, target)) return fail(res, 404, 'Unknown thread');
        const msg = store.appendMsg(page, target, { author: me.handle, text });
        store.savePage(page);
        try {
          const result = projectNetwork.naturalLink(page, text);
          draftReceipt(page.url, target, result.text);
          return ok(res, { msg, queued: false, project_link: result });
        } catch (e) {
          draftReceipt(page.url, target, `Could not link this reading: ${e.message}`);
          return ok(res, { msg, queued: false, reason: e.message });
        }
      }
      if (/^\/draft-blog(?:\s|$)/i.test(text.trim())) {
        if (notOwner(req, res)) return;
        if (NO_AGENTS) return fail(res, 409, AGENTS_OFF_REASON);
        if (target !== store.PAGE_CHAT && !store.findThread(page, target)) return fail(res, 404, 'unknown thread');
        const dedupe = dedupeCheck([store.pageKey(page.url), target, me.handle, text.trim()]);
        if (dedupe.hit) return data._form
          ? seeOther(res, backTo(data, page, target === store.PAGE_CHAT ? '' : target))
          : ok(res, { msg: dedupe.hit, deduped: true });
        let d;
        try {
          d = prepareDraft(text, page);
        } catch (e) { return fail(res, 400, e.message); }
        const msg = store.appendMsg(page, target, { author: me.handle, text, route: `@${d.agent}` });
        dedupe.remember(msg);
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
        const summoned = await submitDraft(page, target, d, me);
        if (data._form) return seeOther(res, backTo(data, page, target === store.PAGE_CHAT ? '' : target, summoned.reason));
        return ok(res, { msg, ...summoned });
      }
      // `/fresh @claude` or `/relay @codex` typed into the chat box is a
      // command to the bridge, not a message about the page: it goes to every
      // child as a control turn, the reader sees it and a one-line receipt,
      // and no bot is asked anything.
      const ctl = /^\/(fresh|relay)\s+@?(claude|codex|both|all)\s*$/i.exec(text.trim());
      if (ctl) {
        const who = ctl[2].toLowerCase() === 'all' ? 'both' : ctl[2].toLowerCase();
        const line = `/${ctl[1].toLowerCase()} @${who}`;
        const msg = store.appendMsg(page, target, { author: me.handle, text: line, route: '' });
        if (!msg) return fail(res, 404, 'unknown thread');
        const receipt = ctl[1].toLowerCase() === 'fresh'
          ? `${who} restarting with a clean memory — the next message is all it will know; say the context again.`
          : `${who} relaying — a fresh session with a summary of the chat so far.`;
        store.appendMsg(page, target, { author: 'botference', text: receipt });
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
        if (NO_AGENTS || !anyRunning()) return ok(res, { msg, control: line, queued: false });
        controlAll(line);
        return ok(res, { msg, control: line, queued: true });
      }
      // read the thread BEFORE this message joins it: the sticky address is who
      // the reader was talking to up to now, and appendMsg is one line below
      const route = addressOf(target, text, data.route, store.msgsOf(page, target), page);
      const docxDigest = docxDigestOf(res, data, text, route);
      if (docxDigest === null) return;
      const dedupe = dedupeCheck([store.pageKey(page.url), target, me.handle, text.trim()]);
      const anchor = target === store.PAGE_CHAT ? '' : target;
      if (dedupe.hit) {
        return data._form
          ? seeOther(res, backTo(data, page, anchor))
          : ok(res, { msg: dedupe.hit, deduped: true });
      }
      const msg = store.appendMsg(page, target, { author: me.handle, text, route });
      if (!msg) return fail(res, 404, 'unknown thread');
      if (target === store.PAGE_CHAT) blygMark(msg, blygAnswer);
      markTyped(req, msg);
      const msgGaps = attachGaps(req, msg);
      dedupe.remember(msg);
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      startGaps(page, target, msg, msgGaps);
      const summoned = await summon(page, target, text,
        { ...contextExtras(data, docxDigest), routeHint: route, addressed: true }, me);
      // the reading room posted a form: back to the page, carrying any refusal
      if (data._form) return seeOther(res, backTo(data, page, anchor, summoned.reason));
      ok(res, { msg, ...summoned });
    });
  }
  if (req.method === 'POST' && url === '/edit') {
    return readBody(req, res, async data => {
      const me = authorOf(req, res);
      if (!me) return;
      const page = pageOf(req, res, data);
      if (!page) return;
      const msgs = store.msgsOf(page, data.thread_id || store.PAGE_CHAT);
      if (!msgs) return fail(res, 404, 'unknown thread');
      // no author on the wire? this endpoint only ever rewrites your own
      // message, so yours is the right tie-breaker for a shared timestamp
      const found = store.resolveMsg(msgs, pick(data, me.handle));
      if (!found) return fail(res, 404, 'unknown message');
      const msg = found.msg;
      // the bots' words are theirs, and so is every other human's: you may
      // only rewrite what you wrote
      if (msg.author !== me.handle) return fail(res, 403, 'not your message');
      const text = String(data.text || '');
      const changed = text !== String(msg.text || '');
      msg.text = text;
      // re-saving a comment is also how an owner's comment written before
      // provenance existed comes to count as typed by them
      markTyped(req, msg);
      // its gaps: a gap whose instruction did not change keeps its text; a
      // new or changed one is asked for (after the save below)
      const editGaps = attachGaps(req, msg);
      // The code has moved, so what it once printed is a claim about a message
      // that no longer exists. Results (and their directories) go with the
      // edit rather than hanging under a block they were never run from.
      store.deleteRuns(store.pageKey(page.url), store.clearRuns(msg));
      // Editing your message RESENDS it, the way every chat tool does: the
      // conversation restarts from that point. What the bots said after the
      // old version is set aside (folded, not deleted) and the new version goes
      // back to the same address. `resend: false` is the plain rewrite — a
      // ticked checkbox, a fixed link — and a save that changed nothing is one
      // too, whatever the flag says.
      const resend = changed && data.resend !== false && data.resend !== 'false'
        && !msg.kind && String(text).trim();
      let setAside = 0;
      if (resend) {
        setAside = store.supersedeAfter(msgs, msg);
        msg.edited = new Date().toISOString();
      }
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      startGaps(page, data.thread_id || store.PAGE_CHAT, msg, editGaps);
      if (!resend) {
        return ok(res, { msg, ...(found.ambiguous ? { ambiguous: true } : {}) });
      }
      const target = data.thread_id || store.PAGE_CHAT;
      const before = msgs.slice(0, msgs.indexOf(msg));
      const route = addressOf(target, text, msg.route || data.route, before, page);
      const summoned = await summon(page, target, text,
        { routeHint: route, addressed: true, edited: true }, me);
      ok(res, { msg, resent: true, set_aside: setAside, ...summoned,
        ...(found.ambiguous ? { ambiguous: true } : {}) });
    });
  }
  // Ticking a checkbox in a message — usually a BOT's message, which is the
  // whole point: a bot proposes a checklist and the reader works through it in
  // the drawer. So unlike /edit there is no author check; only the box
  // character changes, so nothing a bot said can be rewritten this way.
  if (req.method === 'POST' && url === '/tick') {
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      const msgs = store.msgsOf(page, data.thread_id || store.PAGE_CHAT);
      if (!msgs) return fail(res, 404, 'unknown thread');
      // a checklist lives in the answer, never in the tools summary stamped
      // the same millisecond — resolveMsg knows that, given no kind
      const found = store.resolveMsg(msgs, pick(data));
      if (!found) return fail(res, 404, 'unknown message');
      const msg = found.msg;
      const text = Number.isInteger(data.index) && data.index >= 0
        ? store.setCheckbox(msg.text, data.index, !!data.checked) : null;
      if (text === null) return fail(res, 400, 'index out of range');
      msg.text = text;
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      // …and the bots hear about it: the ticked item, by its text
      const items = text.split('\n').map(l => /^\s*(?:[-*+]|\d+[.)])\s+\[[ xX]\]\s+(.*?)\s*$/.exec(l)).filter(Boolean);
      const item = items[data.index] ? items[data.index][1] : '';
      if (item) for (const c of allChats()) { try { if (typeof c.tick === 'function') c.tick(item, !!data.checked); } catch { } }
      ok(res, { text, ...(found.ambiguous ? { ambiguous: true } : {}) });
    });
  }
  if (req.method === 'POST' && url === '/thread-order') {
    return readBody(req, res, data => {
      const me = authorOf(req, res);
      if (!me) return;
      if (!me.owner) return fail(res, 403, 'owner only');
      const page = pageOf(req, res, data);
      if (!page) return;
      if (!store.reorderThreads(page, data.ids, data.expected))
        return fail(res, 409, 'The comments changed. Refresh and try ordering them again.');
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      ok(res, { ok: true });
    });
  }
  if (req.method === 'POST' && url === '/delete') {
    return readBody(req, res, data => {
      const me = authorOf(req, res);
      if (!me) return;
      const page = pageOf(req, res, data);
      if (!page) return;
      const target = data.thread_id || store.PAGE_CHAT;
      // one resolution for the permission check AND the delete itself, so the
      // two can never disagree about which of two same-millisecond messages
      // this is. A guest who names nobody means themselves.
      const found = data.ts
        ? store.resolveMsg(store.msgsOf(page, target), pick(data, me.owner ? null : me.handle))
        : null;
      // A guest may retract what they wrote and nothing else: sweeping a whole
      // thread (or the page chat) away takes other people's words with it, so
      // that stays the owner's call.
      if (!me.owner) {
        if (!data.ts) return fail(res, 403, 'owner only — you can delete your own messages');
        if (found && found.msg.author !== me.handle) return fail(res, 403, 'not your message');
      }
      let gone = false; // the whole thread went, not just a message
      // whatever is about to be deleted may be holding run output on disk;
      // collect the ids while the messages are still here to ask
      const pkey = store.pageKey(page.url);
      if (!data.ts) {
        if (target === store.PAGE_CHAT) {
          store.deleteRuns(pkey, store.runIdsOf(page.page_chat));
          page.page_chat = [];
        } else {
          const i = page.threads.findIndex(t => t.id === target);
          if (i < 0) return fail(res, 404, 'unknown thread');
          store.deleteRuns(pkey, store.runIdsOf(page.threads[i].msgs));
          page.threads.splice(i, 1);
          gone = true;
        }
      } else {
        const msgs = store.msgsOf(page, target);
        if (!msgs) return fail(res, 404, 'unknown thread');
        if (!found) return fail(res, 404, 'unknown message');
        store.deleteRuns(pkey, store.runIdsOf([found.msg]));
        msgs.splice(found.index, 1);
        // deleting the last message of a thread deletes the thread: an empty
        // one is a highlight on the page that opens onto nothing
        if (target !== store.PAGE_CHAT && !msgs.length) {
          page.threads.splice(page.threads.findIndex(t => t.id === target), 1);
          gone = true;
        }
      }
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      // a deleted thread is a decision leaving the review, exactly as a filed
      // one is a decision entering it
      noteDecisions(page);
      ok(res, { thread_deleted: gone, ...(found && found.ambiguous ? { ambiguous: true } : {}) });
    });
  }
  // Forget a page entirely — record, index row and, if asked, the botference
  // chat behind it. Hard delete on both sides: nothing is archived, because a
  // page the reader deleted from the drawer should not resurface in /resume.
  if (req.method === 'POST' && url === '/delete-page') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      const sid = page.session_id || null;
      const wanted = !!data.delete_session && !!sid;
      // a session two pages point at is the inheritance bug, not a shared
      // chat: deleting it would take the other page's conversation with it
      if (wanted) {
        const other = store.pageWithSession(sid, page.url);
        if (other) return fail(res, 409, `that chat is also claimed by ${other} — its session was left alone`);
      }
      let session_deleted = false;
      if (wanted) {
        // a live bridge owns the session store (it holds the chat in memory
        // and would rewrite the file on its next save): ask it to delete.
        // Stopped, nobody owns the file and we can remove it ourselves.
        // …and it must be THIS page's bridge: a council session is not the
        // plugin bridge's to delete, and the file is not in this workspace
        // …and NEVER a council's. A project-artifact page's chat lives in the
        // reader's own workspace beside everything else that project has ever
        // said; forgetting the PAGE must not destroy it. Phase 1 leaves it
        // exactly where it is.
        // …and with a POOL it must be the child holding THIS page's lane, not
        // any running child: only the one that drove this session has it in
        // memory, and only that one would rewrite the file. `controlFor`
        // answers false when no child holds the lane, which means nobody owns
        // the file and we may remove it ourselves — a sharper answer than
        // "some bridge is up", not a looser one.
        const owner = chatFor(page.url);
        if (owner && owner !== chat) session_deleted = false;
        else if (chat && chat.controlFor(page.url, `/delete ${sid}`)) session_deleted = true;
        else session_deleted = store.deleteSessionFile(sid);
      }
      try { projectNetwork.forgetSource(page.url); }
      catch (e) { return fail(res, 503, 'Could not remove the project-index copy; the page was retained. Retry deletion.'); }
      // decided BEFORE the record goes: afterwards ownerOnlyEvent cannot find it, and a guest would be told the address of a page it
      // never could name
      const hush = !mayRead(page, false);
      store.deletePage(page.url);
      broadcast({ type: 'page', url: page.url }, hush);
      ok(res, { session_deleted });
    });
  }
  // --- what the reader calls it, and what they filed it under ------------
  // Two small edits to a record's metadata, both the OWNER's: a page's name is
  // what everyone else reads, and its tags are how the archive is searched, so
  // neither is a guest's to change. Both accept a form POST as well as JSON —
  // the reading room edits them from a phone.
  if (req.method === 'POST' && url === '/rename-page') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      // the library is one conversation with a name of its own, and the
      // choreography renames the chat after it: it is not a row to relabel
      if (store.isLibrary(page.url)) return fail(res, 400, 'the library is not a page you can rename');
      // an empty title is the way back to the page's own name, never an error
      const saved = store.renamePage(page.url, data.title);
      broadcast({ type: 'page', url: saved.url });
      if (data._form) return seeOther(res, backTo(data, saved));
      ok(res, { title: store.displayTitle(saved), custom_title: saved.custom_title || null });
    });
  }
  if (req.method === 'POST' && url === '/tag-page') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      if (store.isLibrary(page.url)) return fail(res, 400, 'the library is not a page you can tag');
      // a form sends one comma-separated field; the drawer sends an array.
      // store.normalizeTags takes either and is the only place tags are shaped
      const saved = store.tagPage(page.url, data.tags);
      broadcast({ type: 'page', url: saved.url });
      if (data._form) return seeOther(res, backTo(data, saved));
      ok(res, { tags: store.tagsOf(saved) });
    });
  }
  if (req.method === 'POST' && url === '/orphan') {
    return readBody(req, res, data => {
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      // Stored, and NOT broadcast. "Can this passage be found?" is a verdict
      // each TAB reaches for itself — one tab may still be loading, another
      // may have the section folded — and every tab already badges from its
      // own verdict, never from this field. Telling every tab to refetch on
      // it made two tabs that disagreed flip it back and forth for ever: each
      // refetch brought the other tab's answer, which each tab then
      // "corrected". The record keeps the latest verdict for the places that
      // read it later (the Markdown export, the page view), and the next
      // refetch any real change causes carries it.
      if (store.setOrphaned(thread, !!data.orphaned)) store.savePage(page);
      ok(res, { thread });
    });
  }
  // Resolving a thread — the reader saying "handled". Server-side state, like
  // every other thing about a thread, so it survives a reload and shows up on
  // the phone and the other machine.
  //
  // Not owner-only: on a shared companion the people reading the page are the
  // people working through its comments, and the act is free to undo (reopen,
  // or simply reply). It is attributed all the same — `resolved_by` is the one
  // thing a reopen cannot recover.
  //
  // NO CONFIRMATION ANYWHERE IN THIS PATH. Resolving is triage: a dozen clicks
  // in a few seconds down a page that has accumulated too many threads. One
  // request, one write, one broadcast, and the answer is the thread itself so
  // the drawer can reconcile its optimistic redraw without a refetch.
  if (req.method === 'POST' && url === '/resolve') {
    return readBody(req, res, data => {
      const me = authorOf(req, res);
      if (!me) return;
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      // a form has no booleans — and here ABSENT means true: the reading
      // room's reopen button posts an empty field, and only an explicit
      // truthy value resolves
      const on = formBool(data.resolved, true);
      const { changed } = store.setThreadStatus(thread, on ? 'resolved' : 'open', me.handle);
      // the placeholder goes in the same write as the flag, so the card is
      // never blank for even one frame; the agents' paragraph replaces it
      // whenever the job behind it drains
      let queued = false;
      if (on && changed) {
        store.setSummary(thread, store.threadDigest(thread), '');
        queued = summarizeThread(page, thread);
      }
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      noteDecisions(page);
      if (data._form) return seeOther(res, backTo(data, page, on ? '' : thread.id));
      ok(res, { thread, ...(queued ? { summarizing: true } : {}) });
    });
  }
  // "not done" — the reader's answer to a thread the bots claimed handled.
  //
  // Marking a thread ADDRESSED is automatic and needs no endpoint: a bot's
  // reply landing in it does that, in store.appendMsg, which every write path
  // already goes through. UNMARKING is the one thing only a person can mean,
  // so it is the one thing that needs a door. It is the same class of act as
  // reopening — free, undoable, attributable — so it takes the same gate as
  // /resolve (an author, not ownership): on a shared companion the people
  // reading the page are the people working through its comments.
  //
  // The `addressed:true` direction is accepted too, for symmetry and so a
  // second reader can hand a thread back without replying into it, but it is
  // not the path the bots use and nothing in the drawer offers it.
  if (req.method === 'POST' && url === '/addressed') {
    return readBody(req, res, data => {
      const me = authorOf(req, res);
      if (!me) return;
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      // a form has no booleans: absent/""/"0"/"false" all mean "not done"
      const on = formBool(data.addressed, false);
      // "not done" moves only a READY thread back to open — an open one is
      // already there and a filed one is not this button's to reopen; the
      // other direction is refused for a filed thread (store THREAD_MOVES)
      if (on) {
        const r = store.setThreadStatus(thread, 'ready', me.handle);
        if (r.refused) return fail(res, 409, r.refused);
      } else if (store.isAddressed(thread)) {
        store.setThreadStatus(thread, 'open');
      }
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      if (data._form) return seeOther(res, backTo(data, page, thread.id));
      ok(res, { thread });
    });
  }
  // The passage moved under the thread, and the page found it again.
  //
  // A bot's change rewrites the quoted passage; the highlight orphans; the
  // bot's reply says what it now reads. The EXTENSION locates that wording on
  // the live page (the companion has no DOM and must never rewrite an anchor
  // on a claim alone), and this is where a successful locate is made durable —
  // so the highlight is on the new wording on the next visit, on the phone,
  // and in every other tab, and not only in the tab that happened to look.
  //
  // OWNER-ONLY, unlike /resolve and /addressed. Those are opinions about a
  // thread and are free to undo; this EDITS the record's own anchor, and
  // `prior_quote` is the one thing a wrong write here would cost — the "was"
  // half of the before→after, which nothing can recover once it is gone.
  //
  // store.reanchorThread refuses anything but the wording the thread's own
  // last bot message quoted back, so the door cannot be used to set a quote to
  // whatever a client likes.
  if (req.method === 'POST' && url === '/reanchor') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      const r = store.reanchorThread(thread, {
        quote: data.quote, prefix: data.prefix, suffix: data.suffix,
      });
      if (!r.ok) return fail(res, 409, r.reason);
      if (r.changed) {
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
        // the passage a decision was about has been rewritten: the log quotes
        // passages, so it is now quoting one that is no longer there
        noteDecisions(page);
      }
      ok(res, { thread: r.thread, changed: !!r.changed });
    });
  }
  // ---- the mark, changed after the fact --------------------------------
  //
  // THE REPORT. The reader highlighted "Long-term simulations" on a manuscript,
  // discussed it with the bots, and between them decided the passage should go.
  // The thread stayed an amber highlight, because the two tools were a choice
  // made at the moment of selection and never again — so the only route to the
  // red line was to delete the thread and draw the strikeout over the passage a
  // second time, losing the conversation that reached the decision.
  //
  // The mark is a FIELD, so this is a one-key write and every thread ever
  // recorded is convertible — including the ones made before the mark existed,
  // which have no `mark` key at all. Nothing else on the record is touched:
  // `quote`, `prefix`, `suffix`, `prior_quote` and the whole message chain are
  // exactly what they were, which is why the export still signs the annotation
  // with whoever OPENED the thread and why track changes carries straight over.
  //
  // OWNER-ONLY, like /reanchor and unlike /resolve: this edits what the document
  // SAYS about a passage, in the file that goes to somebody else, under the
  // owner's name. A guest may hold an opinion about a thread; they may not draw
  // on the manuscript.
  //
  // IDEMPOTENT: setting the mark it already has is a 200 with `changed: false`
  // and no write and no broadcast. Refused on a document that cannot carry a
  // strikeout, and refused on a FILED thread — see `strikeable`.
  if (req.method === 'POST' && url === '/mark') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      const want = store.cleanMark(data.mark);
      // the REVERSE — back to an ordinary highlight — is not gated on the
      // document: undoing a mark that is already on the record must always be
      // possible, whatever the page has since been decided to be
      if (want === 'strike') {
        if (store.kindOf(page) !== 'pdf') {
          return fail(res, 409, 'a strikethrough is a PDF markup — this page cannot carry one');
        }
        if (store.isResolved(thread)) {
          return fail(res, 409, 'this thread is filed — reopen it to change its markup');
        }
      }
      const changed = store.setThreadMark(thread, want);
      if (changed) {
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
        noteDecisions(page);
      }
      ok(res, { thread, changed });
    });
  }
  // ---- …and the strike a DISCUSSION concluded --------------------------
  //
  // The other half, and deliberately NOT the same act. A bot suggested the
  // passage should come out (`strike:` — store.parseStrikeSuggestion) and the
  // reader agreed. Converting the discussion in place would put the whole
  // conversation — the bot's name, its reasoning, the reader's questions — into
  // the popup of the annotation that goes to the co-author. What the reader
  // wants to hand over is a strikeout with their name on it and a sentence under
  // it, and what they want to do with the discussion is delete it.
  //
  // So this MINTS a second thread: same passage, same anchor, same page number,
  // the strike mark, authored by the OWNER, carrying at most the one short
  // reason the suggestion named and NOT ONE WORD of the conversation. It is a
  // wholly independent record — the discussion may be deleted the second after
  // and this one is untouched — and the only thing connecting them is
  // `from_thread`, which this drawer reads for a "view" link and which nothing
  // in the export has ever heard of.
  //
  // Owner-only for the same reason /mark is, and it summons nobody: a decision
  // the conversation already reached does not need another turn spent on it.
  if (req.method === 'POST' && url === '/strike-from') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const me = authorOf(req, res);
      if (!me) return;
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread: from } = at;
      if (store.kindOf(page) !== 'pdf') {
        return fail(res, 409, 'a strikethrough is a PDF markup — this page cannot carry one');
      }
      // Already struck. A second confirm — a double tap, a chip in another tab,
      // the reader taking the OTHER bot's suggestion, or (the case this was
      // rebuilt for) the bot REISSUING its suggestion because the first note
      // was wrong — must not put a second red line over one passage.
      //
      // The test is the QUOTE, not the thread: two suggestions inside one thread
      // are two opinions about the SAME passage and can only ever produce one
      // strikeout, while a suggestion about a genuinely different passage is a
      // different anchor and mints its own.
      //
      // WHAT CHANGED (2026-08-27). It used to hand the existing thread straight
      // back and do nothing, which was right for a double tap and wrong for
      // everything else: a reader whose first note came out deictic or truncated
      // had NO WAY to correct it — the bot reissued, the chip was confirmed, and
      // the door quietly kept the bad note while the bots told the reader it was
      // fixed. A confirm is the owner's explicit choice of wording, so a DIFFERENT
      // note now REWRITES the note on the strike that is already there.
      //
      // Owner identity and time: untouched and recorded respectively. The card
      // keeps the hand that signed it and the moment it was created (`msgs[0].ts`
      // is the annotation's date and the export's), gains `edited` so the drawer
      // says so, and the thread gains `updated` — a plain ISO stamp, absent on
      // every strike that has never been renoted, so nothing needs migrating.
      // The card and the exported /Contents read the new note because both read
      // `msgs[0].text`, which is the whole of the change.
      //
      // TWO WAYS TO FIND IT, and the LINK comes first. `from_thread` is what
      // this discussion actually minted; the quote is only a guess that it is
      // the same passage, and a guess that goes wrong the moment the anchor
      // drifts — the passage gets rewritten, the thread re-anchors onto the new
      // wording, and a correction from the very discussion that produced the
      // mark would suddenly mint a SECOND red line beside the first. So a
      // confirm coming out of a discussion updates the strike that discussion
      // minted, whatever either of them now quotes; the quote match stays as
      // the fallback for a suggestion that arose somewhere else (a second
      // discussion on the same sentence, another tab, an older record with no
      // link on it at all).
      //
      // WHAT CHANGED AGAIN (2026-08-29). A discussion may now mint SEVERAL
      // cards, so "the strike this thread minted" is no longer a single thing
      // and the link alone cannot say which one a confirm is about. The link
      // match is therefore the CHIP's link — thread, reply and position in that
      // reply — which is exactly "the card this very chip made", and still beats
      // the quote after an anchor has drifted. The quote match then does the
      // work it always did, one rung out: a different chip, a different bot, a
      // different discussion, all landing on the same span.
      //
      // …and the passage that span is measured on may be the BOT's rather than
      // the reader's, where the suggestion named its own (`passage:`). Checked
      // again here and not merely at the lift, because a door must not take a
      // client's word for where a mark may be made.
      //
      // …and it may be on ANOTHER PAGE of this document (`page:`), which the
      // door checks for itself against that page's snapshot text for the same
      // reason it re-checks the passage: a client's word for where a mark may
      // be made is not good enough when the mark is made in the reader's name.
      const passage = String(data.passage || '').trim();
      const wantPage = Number(data.page) > 0 ? Number(data.page) : 0;
      let anchor = { quote: from.quote, prefix: from.prefix, suffix: from.suffix, page: from.page };
      if (passage || wantPage) {
        const r = store.resolvePassage(page, from, passage,
          store.readSnapshot(store.pageKey(page.url)), wantPage);
        if (r.fault) {
          return fail(res, 400,
            `that passage cannot be marked — ${store.strikeFaultWhy(r.fault, r.phrase, wantPage)}`);
        }
        anchor = r.anchor;
      }
      const fromMsg = String(data.from_msg || '');
      const fromIdx = Number(data.from_idx) > 0 ? Number(data.from_idx) : 0;
      const mine = t => ((t.msgs || [])[0] || {}).author === me.handle;
      const struck = (page.threads || []).filter(t => store.markOf(t) === 'strike' && mine(t));
      const already = struck.find(t => t.from_thread === from.id
          && String(t.from_msg || '') === fromMsg
          && (Number(t.from_idx) || 0) === fromIdx)
        // …and the quote match is a match on the SPAN, which on a paged
        // document means the page too: the same sentence can occur on page 2
        // and on page 13, and a change decided for one must not be handed back
        // the strikeout standing on the other.
        || struck.find(t => t.quote === anchor.quote
          && (Number(t.page) || 0) === (Number(anchor.page) || 0));
      // The note, whichever path takes it: NEVER CUT. A note past the cap is
      // refused at the door in the same breath the lift refuses it, because
      // half a replacement sentence on a document is worse than none — the
      // reader who hit this got a strikeout whose note stopped mid-word and was
      // then asked by the bot to paste the rest in by hand.
      const note = String(data.note || '').trim();
      if (note.length > store.STRIKE_NOTE_MAX) {
        return fail(res, 400,
          `that note is longer than ${store.STRIKE_NOTE_MAX} characters — it would have to be cut to fit, and a note is never cut`);
      }
      if (already) {
        const head = (already.msgs || [])[0];
        // RE-ADOPTION. The card has exactly one parent — the discussion standing
        // behind the note it now carries — and this confirm came out of a
        // discussion that may not be the one it had. Editing a long draft
        // surfaces inconsistencies late, and a conversation on page 9 legitimately
        // takes over a mark decided on page 3. `from_thread` moves, the old
        // brood drops it, the new brood gains it, and `prior_threads` keeps the
        // trace so the move is a record rather than an erasure.
        const adopted = store.adoptStrike(already, from.id);
        const renoted = !!(note && head && head.text !== note);
        const remsg = fromMsg && (String(already.from_msg || '') !== fromMsg
          || (Number(already.from_idx) || 0) !== fromIdx);
        // nothing to say, nothing moved: this IS that strike, handed back with
        // no write and no broadcast (the double tap)
        if (!adopted && !renoted && !remsg) {
          return ok(res, { thread: already, deduped: true });
        }
        if (renoted) {
          head.text = note;
          head.edited = true;
          already.updated = new Date().toISOString();
        }
        // …and which reply won, now: the drawer reads `from_msg`/`from_idx` to
        // tell the chosen chip from the ones that were not chosen, and the
        // chosen one may have just changed.
        if (fromMsg) {
          already.from_msg = fromMsg;
          if (fromIdx) already.from_idx = fromIdx; else delete already.from_idx;
        }
        store.savePage(page);
        broadcast({ type: 'page', url: page.url });
        noteDecisions(page);
        return ok(res, { thread: already, updated: renoted, ...(adopted ? { adopted: true } : {}) });
      }
      const thread = store.addThread(page, {
        // the anchor, which is the reader's highlight unless the suggestion
        // corrected it with a `passage:` line of its own
        quote: anchor.quote, prefix: anchor.prefix, suffix: anchor.suffix,
        page_number: anchor.page, mark: 'strike',
        passage_named: !!passage,
        // The note, and the whole of it: the reason the suggestion gave, or
        // nothing at all — in which case the strikeout speaks for itself,
        // exactly as one drawn by hand with an empty composer does (the popup
        // reads "(no note)" and the card reads "the passage was struck through,
        // with no note"). The reader may edit or delete it afterwards like any
        // comment of their own, because it IS one — POST /edit takes it, being
        // the owner's own message, and the card and the export both read
        // `msgs[0].text`, so a hand-edit lands everywhere the confirm does.
        text: note,
        author: me.handle,
        // it lands immediately after the discussion it came out of, so the
        // reader's eye finds it where they are already looking — and page order
        // survives the discussion being deleted, because the index is spent at
        // insertion and never consulted again
        // …and after the ones it already minted, so a brood of three reads in
        // the order the reader confirmed them rather than backwards
        index: Math.max(
          (page.threads || []).indexOf(from),
          ...store.broodOf(page, from.id).map(t => (page.threads || []).indexOf(t)),
        ) + 1,
        from_thread: from.id,
        // …and WHICH suggestion was taken. Both bots may propose a deletion in
        // one thread — the reader asks each in turn and picks the wording they
        // prefer — so the record has to say which reply's chip was the one that
        // was clicked, or the drawer cannot tell the chosen one from the ones
        // that were merely not chosen.
        // …and WHICH suggestion IN that reply, because one reply may now carry
        // up to STRIKE_PER_REPLY_MAX of them and each mints its own card.
        from_msg: fromMsg,
        from_idx: fromIdx,
      });
      store.savePage(page);
      broadcast({ type: 'page', url: page.url });
      noteDecisions(page);
      ok(res, { thread });
    });
  }
  // ---- the question vault ------------------------------------------------
  //
  // OWNER-ONLY, all of it, for the reason /project-page is: these are the
  // reader's own memory and the record of what they keep getting wrong, which
  // is nobody's business over a tunnel. It also spends the owner's agents.
  //
  // "Make a question of this." The passage is either a thread's (the card-head
  // button, and the bot-suggestion chip) or a bare selection's (the pill's
  // third tool, on a page with no thread on that passage at all).
  if (req.method === 'POST' && url === '/question') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      const thread = data.thread_id ? store.findThread(page, data.thread_id) : null;
      if (data.thread_id && !thread) return fail(res, 404, 'unknown thread');
      const made = makeCard(page, {
        thread,
        quote: data.quote,
        page_number: data.page,
        from_msg: data.from_msg,
        hint: data.hint,
        model: data.model,
      });
      if (!made.ok) return fail(res, 400, made.error);
      ok(res, { card: made.card, queued: !!made.queued,
        ...(made.reason ? { reason: made.reason } : {}) });
    });
  }
  // "Revise the card." The other half of the offer above, and the only route
  // in this product that CHANGES a question rather than adding one.
  //
  // The corrected card is read off the RECORD — the message the bot wrote,
  // where the lift already parsed and checked it — and never off the request.
  // The chip therefore carries pointers only (which thread, which reply), the
  // guards that ran at the lift run again here against the vault as it is NOW
  // (a card the reader discarded in between is gone, and this must say so
  // rather than resurrect it), and a client cannot post a card of its own
  // invention into somebody's bank.
  if (req.method === 'POST' && url === '/question-revise') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      const ts = String(data.from_msg || '');
      const msg = (thread.msgs || []).find(m => m && String(m.ts || '') === ts);
      const q = (msg && msg.question) || null;
      // …the refusal FIRST: a revision thrown away at the lift kept its
      // `revises` and no card, and the honest answer to a click on it is what
      // happened, not "there is nothing here"
      if (q && q.rejected) return fail(res, 400, 'that revision was refused when it was written');
      if (!q || !q.revises || !q.card) return fail(res, 404, 'no revision on that reply');
      const vault = questions.readVault();
      const card = questions.findCard(vault, q.revises);
      if (!card) return fail(res, 404, 'that card is no longer in the vault');
      if ((card.source || {}).page_key !== store.pageKey(page.url)) {
        return fail(res, 400, 'that card belongs to another page');
      }
      const revised = questions.reviseCard(vault, q.revises, q.card,
        { model: msg.author, from_msg: ts });
      questions.saveVault(vault);
      broadcast({ type: 'question', url: page.url, card_id: revised.id,
        state: revised.state, revised: true });
      ok(res, { card: revised, revised: true });
    });
  }
  // "They are not the same question." The reader's veto on the duplicate hint,
  // pinned on both cards so it is never offered again. The other two answers to
  // the hint need no door of their own: dropping one of the pair is
  // /quiz-delete, and ignoring it costs a line.
  if (req.method === 'POST' && url === '/quiz-keep') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const vault = questions.readVault();
      if (!questions.keepBoth(vault, data.id, data.other)) return fail(res, 404, 'unknown card');
      questions.saveVault(vault);
      // from the scriptless page: back to the reveal the reader was reading,
      // which now simply has no hint on it
      if (data._form) return seeOther(res, quizBack(data, true));
      ok(res, { ok: true });
    });
  }
  // The vault itself, as JSON: the drawer reads it for its due count, and the
  // tests read it for everything.
  if (req.method === 'GET' && url === '/questions') {
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const vault = questions.readVault();
    const scope = { project: q.get('project') || '', tag: q.get('tag') || '', key: q.get('key') || '' };
    // ?page=<url> asks a SECOND question of the same request: which threads on
    // that page have minted a memory. Deliberately not the `key` scope — the
    // drawer wants the door's count over the WHOLE bank (one bank, every page)
    // and the thread marks for the page it is open on, and folding the two
    // into one filter would make the door say "3 due" when it means "3 due
    // here". The drawer holds a url, not a sha1; either spelling is accepted.
    const key = q.get('page') ? store.pageKey(q.get('page')) : scope.key;
    return ok(res, {
      counts: questions.counts(vault, scope),
      facets: questions.facets(vault),
      due: questions.dueCards(vault, { ...scope, limit: questions.SESSION_MAX }),
      // WHICH THREADS ON THIS PAGE HAVE MINTED ONE, when a page was named:
      // the drawer's own affordance, answered in the request it was already
      // making rather than one per card on the screen.
      threads: key ? questions.threadCounts(vault, key) : undefined,
      // …and what THIS page has due, which is the Memorize tab's own badge.
      // Separate from `counts` on purpose: the header door counts the whole
      // bank, the tab counts where the reader is standing, and the two
      // numbers are different questions with different answers.
      page_counts: key ? questions.counts(vault, { key }) : undefined,
      cards: q.get('all') === '1' ? vault.cards : undefined,
    });
  }
  // THE DRAWER'S OWN VIEW OF THE VAULT, scoped to where the reader IS.
  //
  // The quiz at memory.botference.com is the everything-bank: you go there to
  // revise concepts, on a phone, away from all of this. This is the other half
  // of the same thought — revising the page you are standing on, in the column
  // beside it, while the argument that produced the questions is still open.
  // Same vault, same endpoints, same SM-2: the drawer answers through
  // /quiz-answer like the scriptless page does, and there is exactly one
  // schedule on disk. What this route adds is the SCOPE the drawer needs and
  // the reading room does not: this page, or one of the council projects the
  // page is filed in ("what did I take away from this book").
  if (req.method === 'GET' && url === '/memory') {
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const page = store.readPage(q.get('url') || '');
    if (!page) return fail(res, 404, 'unknown page');
    const key = store.pageKey(page.url);
    const vault = questions.readVault();
    // WHERE THE READER MAY LOOK FROM, and nothing else: this page, and the
    // projects this page is filed in. Never the whole bank — that is the
    // quiz's job, at its own address, and a drawer offering it too would be
    // two homes for one archive.
    const projects = store.projectsOf(page).map(p => ({
      id: `project:${p.id}`, label: p.id,
      ...questions.counts(vault, { project: p.id }),
    }));
    const scopes = [{ id: 'page', label: 'this page', ...questions.counts(vault, { key }) }, ...projects];
    const asked = String(q.get('scope') || 'page');
    const chosen = scopes.some(s => s.id === asked) ? asked : 'page';
    const scope = chosen === 'page' ? { key } : { project: chosen.slice('project:'.length) };
    return ok(res, {
      scope: chosen,
      scopes,
      counts: questions.counts(vault, scope),
      // …each with the sibling that looks like the same question, where there
      // is one (questions.duplicateOf). It rides the card rather than being a
      // request of its own because the tab draws the hint beside the card and
      // a second round trip per card on screen would be absurd for a line the
      // reader may ignore.
      cards: questions.dueCards(vault, { ...scope, limit: questions.SESSION_MAX })
        .map(c => withDuplicate(vault, c)),
    });
  }
  // Answering one. The grade is the whole of the reader's input — right or
  // wrong, one tap — and everything else (the interval, the ease, when it
  // comes back) is SM-2's (questions.grade).
  if (req.method === 'POST' && url === '/quiz-answer') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const vault = questions.readVault();
      const card = questions.findCard(vault, data.id);
      if (!card) return fail(res, 404, 'unknown card');
      const choice = Number(data.choice);
      if (!Number.isInteger(choice) || choice < 0 || choice >= (card.options || []).length) {
        return fail(res, 400, 'that is not one of the options');
      }
      const correct = choice === card.answer;
      questions.grade(card, correct);
      questions.saveVault(vault);
      const s = quizSession(req);
      if (s) { questions.advance(s, card.id, correct); s.last = { id: card.id, choice, correct }; }
      if (data._form) return seeOther(res, quizBack(data, true));
      ok(res, { card, correct });
    });
  }
  // "This card seems wrong." It leaves the rotation at once — a card the
  // reader does not trust must not go on being asked — and keeps everything it
  // had, because the whole point of the source link beside it is that a bot
  // wrote this and bots are wrong sometimes.
  if (req.method === 'POST' && (url === '/quiz-flag' || url === '/quiz-delete')) {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const vault = questions.readVault();
      const done = url === '/quiz-delete'
        ? questions.deleteCard(vault, data.id)
        : questions.flagCard(vault, data.id, data.note);
      if (!done) {
        const there = questions.findCard(vault, data.id);
        if (there) return fail(res, 409, `a ${there.state} card cannot be flagged`);
        return fail(res, 404, 'unknown card');
      }
      questions.saveVault(vault);
      const s = quizSession(req);
      if (s && s.last && s.last.id === data.id) s.last = null;
      if (data._form) {
        return seeOther(res, quizBack(data, false, url === '/quiz-delete' ? 'discarded' : 'flagged'));
      }
      ok(res, { ok: true });
    });
  }
  // THE QUIZ. It lives in the reading room and not in the drawer, and that is
  // the point: the reader reviews on a phone, on a train, away from the Mac the
  // extension is installed on. Scriptless, like every other page here — one
  // card, option buttons that are form posts, and the query string for state —
  // so it works with JavaScript off and cannot get out of step with itself.
  if (req.method === 'GET' && url === '/quiz') {
    const me = hosted.identity(req);
    if (notOwner(req, res)) return;
    const q = new URLSearchParams(req.url.split('?')[1] || '');
    const scope = { project: q.get('project') || '', tag: q.get('tag') || '' };
    const vault = questions.readVault();
    let s = quizSession(req);
    // A filter change is a new sitting, not a re-ordering of this one.
    if (!s || s.scopeKey !== scopeKey(scope) || (!s.last && !questions.sessionCard(vault, s))) {
      s = questions.startSession(vault, scope);
      s.scopeKey = scopeKey(scope);
      quizzes.set(quizWho(req), s);
    }
    // ?reveal=1 paints the answer the reader just gave; anything else is the
    // next card, and asking for the next card is what clears the reveal.
    const reveal = q.get('reveal') === '1' ? s.last : null;
    if (!reveal) s.last = null;
    const shown = reveal ? questions.findCard(vault, reveal.id) : questions.sessionCard(vault, s);
    // where the reading room is, from here: relative on its own hostname,
    // absolute on the vault's own (they are two addresses for one companion)
    const home = readingRoomOrigin(req);
    const nonce = newNonce();
    const html = quizView({ nonce,
      me,
      card: shown,
      home,
      // the quiet way back, on every card and in every state — resolved now,
      // against the live record, so a deleted thread or a deleted page drops
      // the affordance instead of offering a link to nothing
      trace: shown ? traceOf(shown, home) : null,
      // does the source page have a readable copy on this machine? then "the
      // page" is the article view and the quote is a tap from being in context
      read: !!(shown && store.hasSnapshot(String((shown.source || {}).page_key || ''))),
      reveal,
      // …and the sibling that looks like the same question, if there is one.
      // Offered on the reveal only: the reader is deciding what to keep, and
      // the moment to decide that is after the card has been asked, never
      // while they are trying to answer it.
      dup: (reveal && shown) ? (questions.duplicateOf(vault, shown) || null) : null,
      session: { asked: s.asked, right: s.right, wrong: s.wrong, left: Math.max(0, s.queue.length - s.i) },
      counts: questions.counts(vault, scope),
      facets: questions.facets(vault),
      scope,
      // the one-line receipt for a card just taken out of the rotation
      gone: ['discarded', 'flagged'].includes(q.get('gone')) ? q.get('gone') : '',
    });
    return res.writeHead(200, viewHead(nonce, html)).end(html);
  }
  // Ask for the paragraph again — the same job /resolve queues, on demand, for
  // a thread whose summary landed while the bridge was down or which has moved
  // on since it was filed.
  if (req.method === 'POST' && url === '/summarize') {
    return readBody(req, res, data => {
      const me = authorOf(req, res);
      if (!me) return;
      const at = threadOf(req, res, data);
      if (!at) return;
      const { page, thread } = at;
      if (!summarizeThread(page, thread)) return fail(res, 409, 'the agents are off on this companion');
      ok(res, { summarizing: true });
    });
  }
  // the export writes into the OWNER's Obsidian vault, on the owner's disk:
  // never something a guest can trigger
  if (req.method === 'POST' && url === '/export') {
    if (notOwner(req, res)) return;
    return readBody(req, res, async data => {
      // The export is the last chance to know whether this page is a Blygger
      // post: a page never asked about (annotated before this existed, or
      // exported from the pages list) is asked now, before the note is
      // written, and its records labelled by the answer. The same answer says
      // which version the post is NOW, which the note checks old highlights
      // against. Asked before the page is read, as /thread does.
      const blygAnswer = await blygFor(req, data.url, data.blyg_hints, BLYG_ASK_WAIT_MS, { verify: true });
      const page = pageOf(req, res, data);
      if (!page) return;
      if (blygAnswer && blygMod.applyAnswer(page, blygAnswer)) store.savePage(page);
      const post = blygAnswer && blygAnswer.status === 'blyg'
        ? { id: blygAnswer.item.id, version: blygAnswer.item.version, text: blygAnswer.text } : null;
      // `mode` decides what goes in the note: "comments" is the reading
      // without the conversation (see export.mjs). Anything unrecognised —
      // including an older extension that sends nothing — means everything,
      // which is what /export has always done.
      // …except in the library, where the conversation is the whole note:
      // "comments only" would write an empty file, so it is not on offer there
      // (the drawer does not show the chooser for it either).
      const mode = store.isLibrary(page.url) ? 'all' : exportMode(data.mode);
      const cfg = store.readConfig();
      const now = new Date();
      let file;
      // (a message's gaps were written when it was sent: the export asks no agent)
      try { file = exportPage(page, cfg, now, mode, { post }); }
      catch (e) { return fail(res, 500, `export failed: ${e.message}`); }
      // a note for a post the reader follows: that post is now `responded` on the list
      try {
        const posted = page.blyg && page.blyg.status === 'blyg' ? page.blyg.item : null;
        if (posted) following.markResponded(posted.origin, posted.id);
      } catch (e) { console.warn(`[following] ${e.message}`); }
      // …and a PDF is also logged: one row in the vault's reading log
      // (Clippings/read-links.md), tagged papers, linking the note just
      // written (export.mjs, logExportedPaper). `words` and `published` are
      // what the viewer measured; an older extension sends neither and the
      // companion's snapshot of the words answers. The note is written either
      // way: a log that cannot be written costs the row, never the export.
      let logged = { logged: false, log: '' };
      try {
        logged = logExportedPaper(page, file, cfg, now,
          { words: data.words, published: typeof data.published === 'string' ? data.published : '' });
      } catch (e) { console.warn(`[export] reading log not written: ${e.message}`); }
      // a quote_style the config does not name was written as 'plain'; the
      // drawer says so beside the path rather than leaving the reader guessing
      const warning = [quoteStyleOf(cfg.quote_style).refused, commentOrderOf(cfg.comment_order).refused,
        agentStyleOf(cfg.agent_style).refused, calloutTypeOf(cfg.callout_type).refused,
        gapStyleOf(cfg.gap_style).refused, gapAgentOf(cfg.gap_agent).refused,
        gapExportOf(cfg.gap_export).refused].filter(Boolean).join('; ');
      ok(res, { path: file, mode, logged: logged.logged, log: logged.log, ...(warning ? { warning } : {}),
        ...gapCounts(page) });
    });
  }
  // The 'studio' export target (config.js EXPORT_TARGETS): the same page as
  // markdown for Blygger Studio's compose screen, RETURNED, not written. The
  // drawer puts it on the clipboard. Nothing here touches the disk outside
  // .botference, and nothing goes out on the network: no Studio is asked
  // about, no token is read, and (unlike /export) the post's own site is not
  // asked either: the page record's stored check is all it uses.
  if (req.method === 'POST' && url === '/export-studio') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const page = pageOf(req, res, data);
      if (!page) return;
      if (store.isLibrary(page.url)) return fail(res, 400, 'the library has nothing to paste into Studio');
      const mode = exportMode(data.mode);
      const cfg = store.readConfig();
      let text;
      try { text = renderTarget('studio', page, cfg, new Date(), mode, {}); }
      catch (e) { return fail(res, 500, `could not make the paste: ${e.message}`); }
      if (!text) return fail(res, 409, 'nothing to copy yet: highlight a passage or write a comment first');
      const warning = commentOrderOf(cfg.comment_order).refused;
      ok(res, { text, mode, left_out: studioLeftOut(page, mode), ...(warning ? { warning } : {}), ...gapCounts(page) });
    });
  }
  // Model and effort are the reader's standing PREFERENCES, stored in
  // config.json and imposed on the bridge at every wake — so they can be chosen
  // before the agents have ever run, which is when anybody actually wants to
  // choose them. A running bridge is told at once as well; a sleeping one is
  // NOT woken for a setting (waking costs twenty seconds and an idle child).
  // `applies` says which of those happened, and the drawer says so in words.
  const setAgentPref = (res, kind, agent, value, control) => {
    store.saveAgents({ [kind]: { [agent]: value } });
    const live = anyRunning();
    if (live) controlAll(control);
    // a preference the bridge has not been told about yet still moved: every
    // other tab's picker has to follow it now, not at the next wake
    broadcast({ type: 'models', ...modelsPayload() });
    ok(res, { queued: live, applies: live ? 'now' : 'at-wake' });
  };
  if (req.method === 'POST' && url === '/model') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const agent = String(data.agent || '');
      const model = String(data.model || '');
      if (agent !== 'claude' && agent !== 'codex') return fail(res, 400, 'agent must be claude or codex');
      if (!store.MODEL_RE.test(model)) return fail(res, 400, 'bad model id');
      if (NO_AGENTS) return fail(res, 409, AGENTS_OFF_REASON);
      // when the bridge has published its lists — or the cache remembers the
      // ones it published last time — the model must be on them; before that we
      // store blind and let the bridge refuse at wake
      const options = (chat.models().options || {})[agent];
      if (options && options.length && !options.includes(model)) return fail(res, 400, `unknown model for ${agent}`);
      setAgentPref(res, 'model', agent, model, `/model @${agent} ${model}`);
    });
  }
  // reasoning effort: the same picker shape as /model, but the bridge never
  // reports the live level, so the companion is the one keeping score
  if (req.method === 'POST' && url === '/effort') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const agent = String(data.agent || '');
      const level = String(data.level || '');
      if (agent !== 'claude' && agent !== 'codex') return fail(res, 400, 'agent must be claude or codex');
      if (!store.EFFORT_RE.test(level)) return fail(res, 400, 'bad effort level');
      if (NO_AGENTS) return fail(res, 409, AGENTS_OFF_REASON);
      const options = (chat.models().effort.options || {})[agent];
      if (options && options.length && !options.includes(level)) return fail(res, 400, `unknown effort level for ${agent}`);
      setAgentPref(res, 'effort', agent, level, `/effort @${agent} ${level}`);
    });
  }
  // how long the bots' replies should be. A companion setting, not a bridge
  // one: it lives in config.json and is enforced in the envelope, so it holds
  // across restarts and applies to the very next turn.
  if (req.method === 'POST' && url === '/verbosity') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const level = String(data.level || '');
      if (!store.VERBOSITY_LEVELS.includes(level)) return fail(res, 400, 'level must be short or long');
      const cfg = store.saveConfig({ verbosity: level });
      broadcast({ type: 'models', ...modelsPayload() });
      ok(res, { verbosity: cfg.verbosity });
    });
  }
  // who answers first when a turn goes to both bots: 'alternate' (flips each
  // @all turn of a conversation), 'claude' or 'codex'. A companion setting
  // like verbosity: config.json, applied per turn by chat.mjs (firstFor),
  // so it holds across restarts and needs no bridge.
  if (req.method === 'POST' && url === '/first-reply') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const first = String(data.first || '');
      if (!store.FIRST_REPLY.includes(first)) return fail(res, 400, 'first must be alternate, claude or codex');
      const cfg = store.saveConfig({ first_reply: first });
      broadcast({ type: 'models', ...modelsPayload() });
      ok(res, { first_reply: cfg.first_reply });
    });
  }
  // hand an agent's own context back to it (compaction/handoff). Never worth
  // starting the bridge for: with nothing running there is no context to relay.
  if (req.method === 'POST' && url === '/relay') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const agent = String(data.agent || '');
      if (!['claude', 'codex', 'both'].includes(agent)) return fail(res, 400, 'agent must be claude, codex or both');
      if (NO_AGENTS) return fail(res, 409, AGENTS_OFF_REASON);
      if (!anyRunning()) return fail(res, 409, 'agents are idle — nothing to relay');
      controlAll(`/relay @${agent}`);
      ok(res, { queued: true });
    });
  }
  // the mic button: a recorded clip in, its words out (frontends/shared/transcribe.mjs)
  if (req.method === 'POST' && url === '/transcribe') {
    return readBody(req, res, async data => {
      const r = await transcribeRequest(data);
      res.writeHead(r.status, JSON_HEAD).end(JSON.stringify(r.body));
    });
  }
  if (req.method === 'GET' && url === '/transcribe') {
    return ok(res, whisperStatus());
  }
  // the mic's words, made terse by a bot before the reader sends them. The
  // answer comes back to this request alone; nothing is posted or stored.
  if (req.method === 'POST' && url === '/tidy') {
    return readBody(req, res, async data => {
      const me = authorOf(req, res);
      if (!me) return;
      const page = pageOf(req, res, data);
      if (!page) return;
      const thread = data.thread_id ? store.findThread(page, data.thread_id) : null;
      if (data.thread_id && !thread) return fail(res, 404, 'unknown thread');
      const r = await tidyComment(page, {
        text: data.text, thread, quote: data.quote, page_number: data.page,
        mark: data.mark, model: data.model,
      });
      if (!r.ok) return fail(res, 409, r.error);
      ok(res, { text: r.text, by: r.by });
    });
  }
  // the no-summary restart: a bot that has gone wrong (stuck refusing an
  // ordinary topic, say) comes back knowing only what is sent next
  if (req.method === 'POST' && url === '/fresh') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      const agent = String(data.agent || '');
      if (!['claude', 'codex', 'both'].includes(agent)) return fail(res, 400, 'agent must be claude, codex or both');
      if (NO_AGENTS) return fail(res, 409, AGENTS_OFF_REASON);
      if (!anyRunning()) return fail(res, 409, 'agents are idle — nothing to restart');
      controlAll(`/fresh @${agent}`);
      ok(res, { queued: true });
    });
  }
  // stopping a turn stops it for everyone in the room
  if (req.method === 'POST' && url === '/interrupt') {
    if (notOwner(req, res)) return;
    return readBody(req, res, data => {
      if (!data.url) return fail(res, 400, 'url required');
      const nu = store.normUrl(data.url);
      // Asked of EVERY child, not just this page's own. A page's turns are
      // almost always on its own lane, but a make-artifact turn is borrowed
      // into the project's (POST /make-artifact) — and a stop button that
      // cannot stop the turn the reader is watching is a stop button that does
      // not work. Only the child actually holding this url's turn answers yes.
      ok(res, { interrupted: allChats().some(c => c.interrupt(nu)) });
    });
  }
  return fail(res, 404, 'not found');
}

if (process.env.PLUGIN_NO_LISTEN !== '1') {
  acquireLock();
  store.readConfig(); // materialize defaults on first run
  const server = http.createServer(safeHandler);
  process.on('uncaughtException', e => crashHandler('an uncaught exception', e, { listening: server.listening }));
  process.on('unhandledRejection', e => crashHandler('an unhandled rejection', e, { listening: server.listening }));
  // the Hub's live dictation (hub-live.mjs): one ticketed socket piped to Council's Cohere worker
  server.on('upgrade', createHubLive({ keyDir: secretsDir(), log: line => console.log(line) }));
  attachWs(server, {
    path: '/ws',
    others: [HUB_LIVE_PATH],
    // a browser cannot set headers on an upgrade, so the shared password may
    // ride the query string (?auth=…&handle=…); cookies work too
    // a website's page can open a socket to the loopback too, and would hear
    // every event: the same Origin rule as every HTTP request
    // (a promise when an Access token has to be checked first)
    authorize: req => {
      const gate = () => !hostBlocked(req) && !(originOf(req) === 'foreign' && isLocalDirect(req)) && !sourceRefused(req) && hosted.authorized(req);
      return access && !isLocalDirect(req) ? access.resolve(req).then(gate, () => false) : gate();
    },
    onOpen(ws, req) {
      ws.send(JSON.stringify({ type: 'hello' }));
      standingOf.set(ws, standingFor(req));
      wsClients.add(ws);
      syncWatchers();
      ws.onclose = () => { wsClients.delete(ws); syncWatchers(); };
    },
  });
  // Ctrl-C / launcher stop: run the exit hooks (lock file) and take the
  // bridge child with us instead of orphaning it
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => { blygPublish.stopAll(); for (const c of allChats()) c.stop(); process.exit(0); });
  }
  server.listen(PORT, '127.0.0.1', () => {
    const p = server.address().port;
    // the Following refresh timer: armed only while something is followed, and
    // only when Blygger checks are on (it fetches from the web)
    if (blygChecksOn()) following.start();
    console.log(`Web annotator companion live at http://127.0.0.1:${p} — workspace: ${store.ROOT}`);
    // the projects `botference site` registered (markers.mjs), read once now
    // and again on POST /sites/rescan; the skipped ones are said, never hidden
    try {
      const m = blog.rescanMarkers();
      const roots = [...new Set(m.sites.map(x => x.root))];
      if (roots.length || m.skipped.length) {
        console.log(`· registered projects in scope: ${roots.length}${roots.length ? ` (${roots.map(r => path.basename(r)).join(', ')})` : ''}`);
      }
      for (const x of m.skipped) console.log(`· skipped ${x.root}: ${x.why}`);
    } catch (e) { console.log(`· could not read the project registry: ${e.message}`); }
    if (NO_AGENTS) console.log('--no-agents: bots are off; annotations and export still work');
    if (HOSTED) {
      console.log(HOSTED_AUTH === 'access' ? '--hosted: remote visitors sign in with Cloudflare Access; localhost stays the owner'
        : HOSTED_AUTH === 'either' ? '--hosted: Cloudflare Access sign-in OR the password (hosted_auth "either" is a transition: move to "access"); localhost stays the owner'
        : '--hosted: remote visitors need the password; localhost stays the owner');
      console.log(`  reading room: /pages   agent grants: ${hosted.grantsFile}`);
      // what this companion trusts, said once at start (no secrets, no emails): the sign-in mode, the public names, the memorizer's name
      console.log(`  sign-in: ${HOSTED_AUTH}   people: ${HOSTED_PEOPLE_SETTING === 'owner-only' ? 'owner only' : 'owner and guests'}   trusted names: ${PUBLIC_HOSTS.join(', ') || '(none)'}   memorizer: ${[...MEMORY_HOSTS].join(', ') || '(none)'}`);
    }
    // One anonymous "someone started this today", at most once a day, and only
    // if this build was given an api secret at all (beacon.mjs). Deliberately
    // after listen(): nothing about serving waits on it, and it cannot fail
    // in a way anybody notices.
    beacon.ping({ dir: store.DIR, config: store.readConfig() })
      .then(r => { if (r.sent) console.log('· anonymous usage ping sent (BOTFERENCE_NO_TELEMETRY=1 to opt out)'); })
      .catch(() => { });
  });
  // heartbeat: dead extension workers surface, live ones stay warm
  setInterval(() => {
    // a connection whose Access token has expired is closed here (the client reconnects with a fresh one)
    const t = Date.now();
    let closed = 0;
    for (const res of [...sseClients]) { if (connectionLive(standingOf.get(res), t)) res.write('data: {"type":"ping"}\n\n'); else { sseClients.delete(res); res.end(); closed++; } }
    for (const ws of [...wsClients]) { if (connectionLive(standingOf.get(ws), t)) ws.send('{"type":"ping"}'); else { wsClients.delete(ws); ws.close(); closed++; } }
    if (closed) syncWatchers();
  }, HEARTBEAT_MS).unref();
}
