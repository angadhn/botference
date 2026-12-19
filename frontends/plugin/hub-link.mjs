// hub-link.mjs — THE HUB LINK: the owner's hosted Blygger Hub (a server function on their blog) asks this companion, server to
// server, to file a reply the owner wrote in the Hub on a phone, to fill its `/tk` gaps with an agent on the owner's subscription,
// and to publish it through the publish queue. SPEC.md "The hub link" is the contract; this file is all of it but the HTTP wiring
// (server.mjs, one dispatch block) and the CLI (hub-link-cli.mjs).
//
// THE LINK IS ITS OWN PRINCIPAL. It is never the owner (hosted.isOwner), never a guest, and its credentials (the four x-hub-link-*
// headers) are read by nothing but `/hub-link/*`. It can do exactly HUB_LINK_ROUTES and nothing else: it cannot read pages, threads
// or settings, and it never reaches `/blyg-publish/*`.
//
// THE KEY. `hub-link.json` in the secrets folder (shared/secrets.mjs), mode 0600: { key_id (8 hex), secret (32 random bytes,
// base64url), hub_origin (an https origin), publish (HUB_LINK_PUBLISH), created_at }. Made on the machine (`botference hub-link
// pair`), replaced (`rotate`: the old key is refused at once) or deleted (`off`: every /hub-link/* route is then 404). Read at every
// request, so each takes effect without a restart. The secret is printed once, at pair or rotate, and is never in a response or a log.
//
// A SIGNED REQUEST. POST, application/json, at most HUB_LINK_LIMITS.bodyBytes, no Origin header (a page in a browser always sends
// one; the Hub's server never does), no query string, and these headers:
//   x-hub-link-key    the key id
//   x-hub-link-ts     unix seconds; within HUB_LINK_LIMITS.skewSec of this machine's clock
//   x-hub-link-nonce  16 random bytes, 32 lowercase hex; never seen in the last HUB_LINK_LIMITS.nonceMs
//   x-hub-link-sig    64 lowercase hex: HMAC-SHA256, keyed with the secret's 32 bytes (base64url-decoded), of
//                     "v1\nPOST\n<path>\n<ts>\n<nonce>\n<lowercase hex sha256 of the exact body bytes>"
// Every failure of the signature is the same answer, 401 {"ok":false,"error":"refused"}; the log says only which check failed.
//
// IDEMPOTENT BY `rid`. The Hub names each reply with its own id and sends it again (a held reply, a double tap, a retry after a
// timeout) with the same id. The companion keeps rid → its record in `hub-link-replies.json` (the companion's data folder, 0600,
// written atomically, an unreadable file never written over): a repeated reply, publish or cancel answers the state as it is and
// does nothing a second time, across restarts. The nonce cache is in memory only: a restart forgets it, which is harmless because
// every write is idempotent by rid and a replay is still bounded by the timestamp window.
//
// LOGS: the rid's first 8 characters, a state, a reason code. Never a text, a quote, the secret, a signature or a body.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { writeJson, readJsonState, warnUnreadable } from './fsjson.mjs';
import { createRequire } from 'node:module';
import { encodedBytes, checkFields, rewriteNote, withPrompts, promptsChangelog, PROMPTS_SAY, EDIT_SAY, STALE_SAY, UNCHANGED_SAY, POST_LIMITS } from './hub-posts.mjs';
import { ENTRY_STATES, OPEN_STATES, hubChoicesOf } from './blyg-queue.mjs';
import { RUNNING_MODES, CHOSEN_GONE_SAY } from './blyg-run.mjs';
import { isPublishableMsg, PROMPT_MODES, LIMITS as NOTE_LIMITS } from './blyg-note.mjs';
import { audioTypeOf, sniffAudio, SPEECH_LIMITS } from './hub-speech.mjs';
import { IMAGE_LIMITS, IMAGE_TYPE, startsLikeJpeg } from './hub-image.mjs';
import { FIGURE_SERVE_PATH_RE, IMAGE_SERVE_PATH_RE } from './tk-figure-serve.mjs';
import { pagesOf, bodyText, partAt, placeWhole, contentsOf, footnotesFor } from './clippings.mjs';
import { SHELVES as LIBRARY_SHELVES, LIST_KINDS as LIBRARY_LIST_KINDS, VISIBILITIES as LIBRARY_VISIBILITIES } from './hub-library.mjs';
import { CLIP_FAILURES } from './clip.mjs';
import { WHERE as LIBRARY_WHERE, RELEASE_SAY } from './library-notes.mjs';
const CLIPPING_ID_RE = /^[0-9a-f]{16}$/;
const TK_USED_WORDS = Object.freeze(['none', 'web', 'notes', 'both']);
// (what `earlier` answers: public facts of zero or one post)
const earlierView = list => (list || []).filter(e => e && e.post).map(e => ({ id: String(e.post), address: String(e.address || ''), permalink: String(e.permalink || ''),
  title: String(e.title || '').slice(0, 120), date: String(e.date || ''), version: Number(e.version) || 1 }));
// the /tk grammar, shared with the drawer (where each gap sits in the reply's text)
const Grammar = createRequire(import.meta.url)('./extension/tkgrammar.js');

export const HUB_LINK_FILE = 'hub-link.json';
export const HUB_LINK_REPLIES_FILE = 'hub-link-replies.json';
export const HUB_LINK_VERSION = 'v1';
/** What the Hub may do about publishing, one value in the key file (`publish`), changed only on the machine (never over HTTP):
 *    drafts-only  a reply is filed (and its gaps filled) and stops there: `saved`; the owner publishes it from the drawer
 *    one-click    a reply sent with "Publish now", or a saved one the Hub asks to publish, is pressed into the publish queue */
export const HUB_LINK_PUBLISH = Object.freeze(['drafts-only', 'one-click']);
/** Whether the link is there, one value derived from the key file at each request (linkGateOf):
 *    off     no key file: every /hub-link/* route is 404
 *    on      a well-formed key: the routes answer signed requests
 *    broken  a key file that is not readable or not the shape `pair` writes: 404 like off, said once in the log; never written over */
export const HUB_LINK_GATES = Object.freeze(['off', 'on', 'broken']);
export const HUB_LINK_LIMITS = Object.freeze({
  bodyBytes: 16 * 1024,
  skewSec: 120,
  nonceMs: 10 * 60 * 1000,
  nonceMax: 5000,
  requestsPerMinute: 30,
  repliesPerHour: 20,
  publishesPerDay: 10,
  statusRids: 20,
  libraryPerMinute: 150,
  // a plot page sent to the Hub, gzipped (a base64 answer of 3.5 MB stays far under the 6 MB a synchronous function may answer); the page itself is at most the tk-figures limit (6 MB)
  figureGzBytes: 2_600_000,
  // (the ONE length limit is bodyBytes, the encoded body: no separate character counts, so no script passes one and fails the other)
  withdrawnMax: 500,
  // a reply's text read back (`status {text:true}`): for at most this many rids at once, and the agent passages of one reply cut at
  // this many bytes in all (its own words are already bounded by bodyBytes)
  textRids: 5,
  // …and ONE size for one reply's blocks, own words and agent passages together, measured after JSON encoding (the owner may have
  // made the message far longer on the computer); the whole answer of a status with text is then bounded too
  blocksJsonBytes: 48 * 1024,
  textResponseBytes: 256 * 1024,
  // how long a status waits for a rid still being filed before answering 503 (inside the Hub's 8 s fetch timeout)
  statusWaitMs: 5000,
  // a recording's body is read before its signature can be checked: at most this many at once, each within this time
  audioReading: 2,
  audioReadMs: 20000,
});
/** HOW A PUBLISH GOES, one value on `publish` (`as`; absent: as-asked):
 *    as-asked  as the reply asked: added to its earlier post when it was sent with `add_to`, else a new post
 *    new       a new post, whatever `add_to` said (the owner's answer when the earlier post can no longer take it) */
export const HUB_LINK_PUBLISH_AS = Object.freeze(['as-asked', 'new']);
/** WHETHER A REPLY SENT WITH `add_to` CAN GO INTO THAT POST NOW, one value derived at each view from the plugin's own answer
 *  (blyg-run earlierOf: the newest post published from that page, its note unchanged, every comment still there, the same target):
 *    ready       that post is the one a comment on this page would be added to now
 *    cannot-add  it is not (gone, changed outside, another post since, or the add commands are not set up) */
export const HUB_LINK_ADD_STATES = Object.freeze(['ready', 'cannot-add']);
const POST_ID_RE = /^[0-9A-Za-z_-]{1,64}$/;
/** WHAT A REPLY IS ABOUT, one list (a reply has exactly one; the record keeps it in `target`; targetOf is the one function that reads it
 *  from a request, and refuses a request with none or with two):
 *    post      a blyg post of the Feed (`post: {page, origin, id}`) and a passage of it
 *    clipping  one of the owner's allow-listed clippings (`clipping: <id>`) and a passage of it
 *    compose   nothing: a stand-alone short post (`compose: true`), no quote, no sources, no mention. Its thread sits on ONE fixed private
 *              page record, "posts written from the Hub" (composeUrlOf: a constant address under the Hub's own origin from the pairing,
 *              never fetched, never published as a source or a link), so the thread, note and queue path is the one the others use. */
export const HUB_LINK_TARGETS = Object.freeze(['post', 'clipping', 'compose', 'library']);
/** The synthetic page record's address under the Hub's origin (an https origin: hubOriginOf). Nothing is ever fetched from it. */
export const HUB_COMPOSE_PATH = '/blyg/hub/written-here';
export const HUB_COMPOSE_TITLE = 'Posts written from the Hub';
export const composeUrlOf = origin => `${String(origin).replace(/\/+$/, '')}${HUB_COMPOSE_PATH}`;
/** → { kind } | { error } (a 400's words): exactly one of `post`, `clipping`, `compose` (which is `true`, and has no quote and no add_to). */
export function targetOf(data) {
  const named = HUB_LINK_TARGETS.filter(k => (k === 'compose' ? data.compose : data[k]) !== undefined);
  if (named.length !== 1) return { error: named.length ? `exactly one of post, clipping or compose, not ${named.join(' and ')}` : 'post, clipping or compose required' };
  const kind = named[0];
  if (kind === 'clipping' && !(typeof data.clipping === 'string' && CLIPPING_ID_RE.test(data.clipping))) return { error: 'clipping must be an id from clippings' };
  if (kind === 'compose') {
    if (data.compose !== true) return { error: 'compose must be true' };
    if (data.quote !== undefined) return { error: 'a stand-alone post has no quote' };
    if (data.add_to !== undefined) return { error: 'a stand-alone post is never added to an earlier one' };
  }
  // a comment on a saved book or paper (hub-library.mjs): its record's key, the section it is in, and where the selection began there
  if (kind === 'library') {
    if (!(typeof data.library === 'string' && /^[0-9a-f]{40}$/.test(data.library))) return { error: 'library must be a record key from library' };
    if (!Number.isInteger(data.section) || data.section < 0 || data.section > 1_000_000) return { error: 'section must be a whole number' };
    if (data.start !== undefined && !(Number.isInteger(data.start) && data.start >= 0 && data.start <= 10_000_000)) return { error: 'start must be a whole number' };
    if (data.add_to !== undefined) return { error: 'a comment on a book or paper is never added to a post' };
    if (data.notes !== undefined && typeof data.notes !== 'boolean') return { error: 'notes must be true or false' };
    if (data.into !== undefined && !LIBRARY_WHERE.includes(data.into)) return { error: `into must be one of ${LIBRARY_WHERE.join(', ')}` };
    if (data.intent !== 'draft') return { error: 'a comment on a book or paper is saved, never published: intent must be draft' };
  }
  return { kind };
}
/** The reply's intent, from the Hub's two buttons. */
export const HUB_LINK_INTENTS = Object.freeze(['publish', 'draft']);
/** THE POST'S PROMPTS, CHOSEN IN THE HUB (`prompts` on `reply`, a draft or a publish, on `publish`, and on the `prompts` route that changes it
 *  later): ONE named value, one of blyg-note.mjs PROMPT_MODES, or absent. Absent is "no choice": a new post is locked (the default), a
 *  post that is added to keeps the choice it has (blyg-run startEdit). The Hub's preview shows the choice and sends it with every filing and
 *  press of a reply that holds an agent passage; a record keeps the last one it was given. Anything else is refused (400) before anything is
 *  filed or pressed. → { prompts: '' | one of PROMPT_MODES } | { error } */
export function promptsAsked(data) {
  if (data.prompts === undefined) return { prompts: '' };
  if (typeof data.prompts !== 'string' || !PROMPT_MODES.includes(data.prompts)) return { error: `prompts must be one of ${PROMPT_MODES.join(', ')}` };
  return { prompts: data.prompts };
}
/** Every route, one table: the handler is looked up here and nowhere else (an unknown name is 404). */
export const HUB_LINK_ROUTES = Object.freeze({
  ping: Object.freeze({ path: '/hub-link/ping', does: 'answers the link version and the publish setting' }),
  reply: Object.freeze({ path: '/hub-link/reply', does: 'files a reply as a thread on the post\'s page record; presses it when asked and allowed' }),
  status: Object.freeze({ path: '/hub-link/status', does: 'the state of up to 20 replies by rid' }),
  publish: Object.freeze({ path: '/hub-link/publish', does: 'presses a saved reply into the publish queue' }),
  // several saved drafts that answer the SAME post, published together as ONE new post (one queue entry, one run, one version): all or none
  'publish-together': Object.freeze({ path: '/hub-link/publish-together', does: 'presses two or more saved drafts on the same post into the publish queue as one post' }),
  cancel: Object.freeze({ path: '/hub-link/cancel', does: 'takes a reply out of the queue while it has not started, or throws a saved draft away' }),
  // the post the publish queue is paused on (blyg-queue runAction): the run's own retry and forget, only for the reply whose post it is
  retry: Object.freeze({ path: '/hub-link/retry', does: 'tries again the post the queue is paused on (its failed publish step run again)' }),
  forget: Object.freeze({ path: '/hub-link/forget', does: 'forgets the post the queue is paused on: the run ends here, nothing is run on the site, the queue carries on' }),
  redo: Object.freeze({ path: '/hub-link/redo', does: 'asks the agent again for one passage of a saved draft' }),
  // speech (hub-speech.mjs): the body of `transcribe` is the recording itself, not JSON, and its type and length are signed too
  // the owner's allow-listed clippings (clippings.mjs): the list, and one clipping's text
  clippings: Object.freeze({ path: '/hub-link/clippings', does: 'the allow-listed clippings, by collection: facts only' }),
  clipping: Object.freeze({ path: '/hub-link/clipping', does: 'one allow-listed clipping: its facts, its markdown and plain text, paged' }),
  // paste a link (clip.mjs): the Hub sends one web address; the computer fetches it (guarded), clips it, and adds it to a collection: a job
  clip: Object.freeze({ path: '/hub-link/clip', does: 'starts clipping one pasted web address into the clippings folder and a collection: a job' }),
  'clip-job': Object.freeze({ path: '/hub-link/clip-job', does: 'a clip job: fetching, extracting, saved with its clipping, or failed' }),
  // "Remove from Reading" (clip.mjs): takes one LISTED clipping off its collection's list; the file stays in the folder, no record is touched
  'clip-remove': Object.freeze({ path: '/hub-link/clip-remove', does: 'takes one listed clipping (by id) off its collections\' lists: only a listed name leaves a list; no file is deleted, none is added, no reply record is touched' }),
  earlier: Object.freeze({ path: '/hub-link/earlier', does: 'the owner\'s published reply to a blyg post that a new reply can be added to' }),
  transcribe: Object.freeze({ path: '/hub-link/transcribe', does: 'starts turning a recording into text: a job', body: 'audio' }),
  'transcribe-claude': Object.freeze({ path: '/hub-link/transcribe-claude', does: 'transcribes a recording with Claude Code: a job', body: 'audio' }),
  transcript: Object.freeze({ path: '/hub-link/transcript', does: 'a speech job: pending, done with its text, or failed' }),
  // a picture from the reply box's "Add image" (hub-image.mjs): the body is the JPEG itself; signed like a recording
  // "Published" in the Hub (hub-posts.mjs): the owner's published short posts, one post's body, and an edit of one (queued like an addition)
  posts: Object.freeze({ path: '/hub-link/posts', does: 'a page of the published posts, newest first: id, first words or title, date, address' }),
  post: Object.freeze({ path: '/hub-link/post', does: 'one published post for editing: its body, its title when it has one, and the hash of its note' }),
  // the post's prompts (blyg_prompts): the choice of a saved draft or a reply still waiting in the queue, and the republish of a published post with only it changed
  prompts: Object.freeze({ path: '/hub-link/prompts', does: 'changes the prompts choice (locked or shown) of a saved draft or of a reply still waiting in the queue' }),
  'prompts-edit': Object.freeze({ path: '/hub-link/prompts-edit', does: 'republishes one published post (or published library note) with only its prompts choice changed: the same version, a generated changelog line, nobody told' }),
  edit: Object.freeze({ path: '/hub-link/edit', does: 'rewrites one published post\'s body (and one-line title) in its own note, if its hash is still the one given, and queues it to publish as a new version' }),
  // "Library" (hub-library.mjs): the owner's saved books and papers, read one section at a time; read only, no reply record is touched
  library: Object.freeze({ path: '/hub-link/library', does: 'a page of the saved books and papers (kind book or pdf only), newest first' }),
  'library-doc': Object.freeze({ path: '/hub-link/library-doc', does: 'one saved book or paper: its facts, its sections and where the owner left off' }),
  'library-section': Object.freeze({ path: '/hub-link/library-section', does: 'one section\'s text (a PDF page, a book chapter) with the threads placed in it' }),
  'clipping-threads': Object.freeze({ path: '/hub-link/clipping-threads', does: 'the comments on one page of a saved essay: the threads of the page record for the essay\'s own address, placed in that page\'s text (read only; none while the address is unconfirmed)' }),
  'library-figure': Object.freeze({ path: '/hub-link/library-figure', does: 'one raster picture of a book (a figure) or of a PDF page, whole or refused, in base64' }),
  'library-place': Object.freeze({ path: '/hub-link/library-place', does: 'keeps where the owner is in a book or paper (section and offset)' }),
  'library-holding': Object.freeze({ path: '/hub-link/library-holding', does: 'frees up space for a document on the Not reading shelf by moving its saved text and pictures to a trash folder (plan, trim, restore), or lists and empties the old trash' }),
  'library-bookmark': Object.freeze({ path: '/hub-link/library-bookmark', does: 'adds, renames or removes a bookmark in a book or paper (kept beside the records); answers the document\'s bookmarks' }),
  'library-notes': Object.freeze({ path: '/hub-link/library-notes', does: 'a book or paper\'s running note (a draft in the owner\'s site): its status, whether comments are added to it, its title' }),
  'library-gap': Object.freeze({ path: '/hub-link/library-gap', does: 'asks the agent again for one passage of the owner\'s own comment on a book or paper (redo), or changes that passage\'s instruction and asks (edit); the document\'s note entry follows' }),
  'library-edit': Object.freeze({ path: '/hub-link/library-edit', does: 'changes the words of the owner\'s own first message of a comment on a book or paper (one written through the Hub or left by an agent for the owner); the note entry follows' }),
  'library-visibility': Object.freeze({ path: '/hub-link/library-visibility', does: 'marks a book, a paper or an essay (a saved web page) for the owner\'s public shelf, or takes it off (private or public; kept beside the records), or says which it is' }),
  'library-cover': Object.freeze({ path: '/hub-link/library-cover', does: 'the cover picture of one MARKED book, paper or essay (an EPUB\'s own cover, a paper\'s first page, an essay\'s site favicon), made smaller, whole or refused, in base64; an unmarked one is refused' }),
  'library-shelf': Object.freeze({ path: '/hub-link/library-shelf', does: 'puts a book or paper on the shelf reading, not-reading or put-away (kept beside the records; put away also makes it private, and no list shows it)' }),
  // a plot an agent made, shown live in the Hub's preview (tk-figure-serve.mjs): one page of the site's plots tree, read only
  figure: Object.freeze({ path: '/hub-link/figure', does: 'one interactive plot page of the site (assets/plots/<essay>/<file>.html), after the tk-figures content rules, gzipped, in base64; or one picture (assets/imgs/<essay>/<file>.svg|png|jpg|webp) with its type, in base64; or refused' }),
  image: Object.freeze({ path: '/hub-link/image', does: 'saves a picture into the site\'s image folder (metadata taken out) and answers its address for the markdown', body: 'image' }),
});
/** The routes of the Library's reader: read only (a place is the one write, to its own file). */
export const LIBRARY_ROUTE_NAMES = Object.freeze(['library', 'library-doc', 'library-section', 'clipping-threads', 'library-figure', 'library-place', 'library-shelf', 'library-visibility', 'library-cover', 'library-notes', 'library-bookmark', 'library-holding', 'library-gap', 'library-edit']);
/** The routes that only read, and are asked once per drawn picture or plot: they share the Library's per-minute allowance and need no readable reply records. */
export const READ_ROUTE_NAMES = Object.freeze([...LIBRARY_ROUTE_NAMES, 'figure']);
const ROUTE_BY_PATH = new Map(Object.entries(HUB_LINK_ROUTES).map(([name, r]) => [r.path, name]));

/** A reply's state as the Hub is told it, DERIVED by linkStateOf from the record, the page and the queue (never stored):
 *    refused        the reply was not filed (answered by `reply` only: nothing is kept)
 *    saved          filed as a thread, not pressed (a draft, drafts-only, or a press that was refused)
 *    filling        pressed; its turn came while an agent's passage was still being written
 *    queued         pressed; waiting for the runner
 *    awaiting_look  pressed; waiting for the owner to look at it on the computer (a forced look, or confirm 'always')
 *    paused         its run failed where the site may have published, and the queue waits for the owner on it (`paused: { can }`: retry,
 *                   forget, as its run offers them): nothing behind it starts until it is resolved
 *    blocked         pressed; waiting behind a post the queue is paused on (it can be cancelled)
 *    publishing     the runner has it (a push run again after a failed check of the live site is still this)
 *    published      live
 *    failed         not published (the entry failed, or it was set aside and is gone)
 *    cancelled      cancelled (from the Hub or the drawer), or the owner deleted the thread
 *  A status for a rid the companion has no record of answers `unknown` (not a state: there is nothing to be in). */
export const HUB_LINK_STATES = Object.freeze(['refused', 'saved', 'filling', 'queued', 'blocked', 'awaiting_look', 'paused', 'publishing', 'published', 'failed', 'cancelled']);
export const HUB_LINK_TERMINAL = Object.freeze(['refused', 'published', 'failed', 'cancelled']);
/** The ONE mapping from a queue entry's state (blyg-queue ENTRY_STATES) to the Hub's. `running` is refined by the run (at a look). */
export const ENTRY_TO_LINK = Object.freeze({ queued: 'queued', filling: 'filling', needs_look: 'awaiting_look', running: 'publishing',
  reverifying: 'publishing', giving_up: 'publishing', published: 'published', failed: 'failed', cancelled: 'cancelled' });
for (const s of ENTRY_STATES) if (!ENTRY_TO_LINK[s]) throw new Error(`hub-link: no Hub state for the queue's ${s}`);

/** A DRAFT'S AGENT PASSAGES, one value derived by fillOf from its gaps (never stored; the gaps' own modes are tkgaps GAP_MODES):
 *    writing  a passage is still being written (pending)
 *    ready    every passage asked for is written (or there is none): Publish will not ask again for what is written
 *    failed   a passage could not be written (`fill_why`: the first reason); Redo asks again */
export const HUB_LINK_FILLS = Object.freeze(['writing', 'ready', 'failed']);
export function fillOf(gaps) {
  const live = (gaps || []).filter(g => g && g.mode !== 'removed');
  if (live.some(g => g.mode === 'pending')) return 'writing';
  if (live.some(g => g.mode === 'failed')) return 'failed';
  return 'ready';
}
/**
 * THE REPLY'S OWN TEXT as blocks, in order: { kind: 'own', text } for the owner's words between passages, and { kind: 'agent', id,
 * instruction, state (its gap's mode), text, model, at, reason? } for each passage (a removed one is left out with its mark). Only the
 * message the link filed (filedMsgOf), never another. → { blocks, cut }: the blocks' JSON is at most `jsonBytes` (UTF-8, after
 * encoding); a block that does not fit has its text cut to fit and the rest are left out (`cut: true`).
 */
export function blocksOf(msg, { jsonBytes = HUB_LINK_LIMITS.blocksJsonBytes } = {}) {
  const text = String((msg && msg.text) || '');
  const gaps = Array.isArray(msg && msg.gaps) ? msg.gaps : [];
  const marks = Grammar.parseGaps(text);
  const all = [];
  let at = 0;
  const own = t => { if (t) all.push({ kind: 'own', text: t }); };
  marks.forEach((m, i) => {
    own(text.slice(at, m.start));
    at = m.end;
    const g = gaps[i];
    if (!g || g.mode === 'removed') return;
    // (`used`: the plain word of what the passage used, oneshot TK_USED; where from (addresses, note paths) stays on the computer)
    all.push({ kind: 'agent', id: String(g.id), agent: g.agent === 'codex' ? 'codex' : 'claude', instruction: String(g.instruction || '').slice(0, 1000), state: String(g.mode), ...(TK_USED_WORDS.includes(g.used) ? { used: g.used } : {}), text: String(g.text || ''),
      model: String(g.model || '').slice(0, 100), at: String(g.at || '').slice(0, 40), ...(g.mode === 'failed' ? { reason: scrubPaths(g.reason).slice(0, 300) } : {}) });
  });
  own(text.slice(at));
  const size = v => Buffer.byteLength(JSON.stringify(v));
  const blocks = [];
  let used = 2;   // the brackets
  for (const b of all) {
    const sep = blocks.length ? 1 : 0;
    if (used + sep + size(b) <= jsonBytes) { blocks.push(b); used += sep + size(b); continue; }
    // the largest cut of its text that fits (characters, so a cut never splits a character)
    let lo = 0, hi = Math.min(b.text.length, jsonBytes);
    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (used + sep + size({ ...b, text: b.text.slice(0, mid) }) <= jsonBytes) lo = mid; else hi = mid - 1; }
    const c = { ...b, text: b.text.slice(0, lo) };
    if (used + sep + size(c) <= jsonBytes) blocks.push(c);
    return { blocks, cut: true };
  }
  return { blocks, cut: false };
}
/** THE MESSAGE THE LINK FILED in a thread: the one with the record's `msg_ts` (the record is what says the link filed it: an owner's
 *  edit on the computer re-stamps the message's channel, and it is still this reply). A record from before `msg_ts` was kept: the
 *  first message, whatever its channel now. Gone (deleted on the computer) → null: the reply has ended. */
/** THE REPLY'S AGENT PASSAGES, one reading: the filed message's gap list without the removed ones (what the view counts, what
 *  `fill` is of, what blocksOf shows); for a text not filed yet, the marks the same grammar would make its gaps from. */
export const liveGapsOf = msg => (Array.isArray(msg && msg.gaps) ? msg.gaps.filter(g => g && g.mode !== 'removed') : Grammar.parseGaps(String((msg && msg.text) || '')));
/** `shown` is taken only for a reply that itself holds an agent passage: a request cannot turn public the prompts of a post (an
 *  earlier one it is added to, least of all) with a reply that asked no agent anything. → '' | the 400's words */
export const PROMPTS_NEED_AGENT_SAY = 'prompts can be shown only for a reply that holds an agent passage';
export const shownRefusal = (prompts, msg) => (prompts === 'shown' && !liveGapsOf(msg).length ? PROMPTS_NEED_AGENT_SAY : '');
export function filedMsgOf(record, thread) {
  if (!record || !thread) return null;
  const msgs = Array.isArray(thread.msgs) ? thread.msgs : [];
  // (a record from before `msg_ts`: the thread's first message, whatever its channel now; the thread was the link's from the start)
  const m = record.msg_ts ? msgs.find(x => x && x.ts === record.msg_ts) : msgs[0];
  return m || null;
}
/** THE FILED TEXT NOW, one value derived by textStateOf from the record's `text_hash` and the message's text (never stored):
 *    as-filed            the words are those the Hub sent
 *    edited-on-computer  the owner changed them on the computer (Publish sends them as they are now) */
export const HUB_LINK_TEXT_STATES = Object.freeze(['as-filed', 'edited-on-computer']);
export const textStateOf = (record, msg) => (!record || !record.text_hash || !msg ? ''
  : textHashOf(msg.text) === record.text_hash ? 'as-filed' : 'edited-on-computer');
export const textHashOf = t => crypto.createHash('sha256').update(String(t == null ? '' : t)).digest('hex').slice(0, 16);
/** What Publish would send for the filed message, as a short hash: its text and every passage's id, mode and text. */
export const textRevOf = msg => crypto.createHash('sha256').update(JSON.stringify([String(msg.text || ''),
  (Array.isArray(msg.gaps) ? msg.gaps : []).map(g => [String(g && g.id), String(g && g.mode), String((g && g.text) || '')])])).digest('hex').slice(0, 12);
/** A saved draft the Hub may still throw away: its thread holds only the filed message, its text as filed (record `text_hash`), and no
 *  passage the owner changed by hand (edited, adopted, removed). */
export function untouchedSinceFiling(record, thread) {
  const m = filedMsgOf(record, thread);
  if (!m || !record.text_hash || thread.msgs.length !== 1 || textHashOf(m.text) !== record.text_hash) return false;
  return !(m.gaps || []).some(g => g && ['edited-by-reader', 'adopted-by-reader', 'removed'].includes(g.mode));
}

/** A record's step, one field (`record.step`), moved only by moveRecord:
 *    saved      the thread is filed; nothing pressed (yet)
 *    discarded  a saved draft the Hub threw away (`cancel`): its thread is deleted; final
 *    pressed    a press was accepted by the queue (`entry_id`); never pressed again for this rid
 *    withdrawn  the Hub cancelled a rid this companion had never seen (the reply may still be on its way): born so, final; a reply
 *               with that rid is refused as cancelled. At most HUB_LINK_LIMITS.withdrawnMax kept (the oldest forgotten first), and
 *               like every record forgotten after 30 days */
export const RECORD_STEPS = Object.freeze(['saved', 'pressed', 'withdrawn', 'discarded']);
// (pressed → saved: only an addition the queue took out because its earlier post could no longer take it: nothing was published)
export const RECORD_MOVES = Object.freeze({ saved: Object.freeze(['pressed', 'discarded']), pressed: Object.freeze(['saved']), withdrawn: Object.freeze([]),
  discarded: Object.freeze([]) });
export class IllegalRecordMove extends Error {}
export function moveRecord(rec, to, facts = {}) {
  if (!RECORD_STEPS.includes(to)) throw new Error(`hub link record: no such step ${String(to).slice(0, 20)}`);
  if (!RECORD_MOVES[rec.step] || !RECORD_MOVES[rec.step].includes(to)) throw new IllegalRecordMove(`hub link record: cannot go from ${rec.step} to ${to}`);
  Object.assign(rec, facts, { step: to });
  return rec;
}

// ---- the key ---------------------------------------------------------------------------------------------------------------------
const KEY_ID_RE = /^[0-9a-f]{8}$/;
const B64URL_RE = /^[A-Za-z0-9_-]{43}$/;
export const keyFileOf = dir => path.join(dir, HUB_LINK_FILE);
export const fingerprintOf = secret => crypto.createHash('sha256').update(String(secret)).digest('hex').slice(0, 8);
/** The Hub's origin, as an https origin, or '' (http, a path, a query, credentials or nonsense are all refused). */
export function hubOriginOf(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { return ''; }
  if (u.protocol !== 'https:' || u.username || u.password || u.search || u.hash || (u.pathname !== '/' && u.pathname !== '')) return '';
  if (!u.hostname || /\s/.test(String(raw).trim())) return '';
  return u.origin;
}
const keyShapeOk = k => !!k && typeof k === 'object' && KEY_ID_RE.test(String(k.key_id)) && B64URL_RE.test(String(k.secret))
  && Buffer.from(String(k.secret), 'base64url').length === 32 && HUB_LINK_PUBLISH.includes(k.publish) && hubOriginOf(k.hub_origin) === k.hub_origin;
/** → { gate (HUB_LINK_GATES), key } — `key` only when the gate is on. */
export function readLinkKey(dir) {
  const file = keyFileOf(dir);
  const got = readJsonState(file);
  if (got.state === 'missing') return { gate: 'off', key: null };
  if (got.state === 'unreadable') { warnUnreadable(file, got.error); return { gate: 'broken', key: null }; }
  if (!keyShapeOk(got.value)) { warnUnreadable(file, new Error('not the shape botference hub-link pair writes')); return { gate: 'broken', key: null }; }
  return { gate: 'on', key: got.value };
}
export const linkGateOf = dir => readLinkKey(dir).gate;
export function newKey({ hub_origin, publish, now = () => new Date() }) {
  return { key_id: crypto.randomBytes(4).toString('hex'), secret: crypto.randomBytes(32).toString('base64url'), hub_origin, publish,
    created_at: now().toISOString() };
}
export const writeLinkKey = (dir, key) => { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); writeJson(keyFileOf(dir), key, { mode: 0o600 }); };
export function deleteLinkKey(dir) { try { fs.unlinkSync(keyFileOf(dir)); return true; } catch (e) { if (e && e.code === 'ENOENT') return false; throw e; } }

// ---- signing ---------------------------------------------------------------------------------------------------------------------
export const SIG_HEADERS = Object.freeze({ key: 'x-hub-link-key', ts: 'x-hub-link-ts', nonce: 'x-hub-link-nonce', sig: 'x-hub-link-sig' });
/** (audio only) the body's sha256, lowercase hex, as signed: the signature is checked with it BEFORE the body is read, then the body
 *  read is checked against it */
export const BODY_HASH_HEADER = 'x-hub-link-body-sha256';
const NONCE_RE = /^[0-9a-f]{32}$/;
const SIG_RE = /^[0-9a-f]{64}$/;
export const bodyHashOf = body => crypto.createHash('sha256').update(Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')).digest('hex');
// (`extra`: the lines a route signs besides the body's hash: `transcribe` signs its content type, exactly as sent, and the body's length)
export const stringToSign = (urlPath, ts, nonce, bodyHash, extra = []) => `${HUB_LINK_VERSION}\nPOST\n${urlPath}\n${ts}\n${nonce}\n${bodyHash}`
  + (extra.length ? `\n${extra.join('\n')}` : '');
/** The signature the Hub sends (here for the tests and for anyone writing the other side). */
export function signRequest(secret, urlPath, ts, nonce, body, extra = []) {
  return crypto.createHmac('sha256', Buffer.from(String(secret), 'base64url')).update(stringToSign(urlPath, String(ts), nonce, bodyHashOf(body), extra)).digest('hex');
}
/** Every header of a signed request (tests; the Hub's link-client.mjs does the same). */
export function signedHeaders({ key_id, secret }, urlPath, body, { ts = Math.floor(Date.now() / 1000), nonce = crypto.randomBytes(16).toString('hex'), extra = [] } = {}) {
  return { [SIG_HEADERS.key]: key_id, [SIG_HEADERS.ts]: String(ts), [SIG_HEADERS.nonce]: nonce, [SIG_HEADERS.sig]: signRequest(secret, urlPath, ts, nonce, body, extra) };
}
const hexEqual = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
/** The nonces seen in the last ttlMs. A full cache refuses (a flood is not let through by forgetting). */
export function createNonceCache({ ttlMs = HUB_LINK_LIMITS.nonceMs, max = HUB_LINK_LIMITS.nonceMax, now = Date.now } = {}) {
  const seen = new Map();
  const sweep = () => { const t = now(); for (const [n, exp] of seen) if (exp <= t) seen.delete(n); };
  return {
    /** → 'fresh' (now remembered) | 'replayed' | 'full' */
    take(nonce) {
      sweep();
      if (seen.has(nonce)) return 'replayed';
      if (seen.size >= max) return 'full';
      seen.set(nonce, now() + ttlMs);
      return 'fresh';
    },
    get size() { sweep(); return seen.size; },
  };
}
/** → { ok: true } | { ok: false, why } — `why` is a reason code for the log, never for the answer. The nonce is taken last, only
 *  for a request whose signature is good (so a forger cannot burn the Hub's nonces). */
/** The checks that need no body: the four headers present and of their form, the current key id, the time within the window. Made
 *  BEFORE a large body is read (the audio route), so an unsigned caller costs no read. → { ok } | { ok: false, why } */
export function preCheck({ headers, key, nowSec }) {
  const h = headers || {};
  const kid = String(h[SIG_HEADERS.key] || ''), tsRaw = String(h[SIG_HEADERS.ts] || ''), nonce = String(h[SIG_HEADERS.nonce] || ''), sig = String(h[SIG_HEADERS.sig] || '');
  if (!kid || !tsRaw || !nonce || !sig) return { ok: false, why: 'missing-header' };
  // (compared in constant time: hashed first, so the lengths are equal)
  if (!crypto.timingSafeEqual(crypto.createHash('sha256').update(kid).digest(), crypto.createHash('sha256').update(String(key.key_id)).digest())) return { ok: false, why: 'wrong-key' };
  if (!/^\d{1,12}$/.test(tsRaw)) return { ok: false, why: 'bad-ts' };
  if (Math.abs(Number(tsRaw) - nowSec) > HUB_LINK_LIMITS.skewSec) return { ok: false, why: 'stale-ts' };
  if (!NONCE_RE.test(nonce)) return { ok: false, why: 'bad-nonce' };
  if (!SIG_RE.test(sig)) return { ok: false, why: 'bad-sig' };
  return { ok: true };
}
export function verifySigned({ headers, urlPath, body, key, nowSec, nonces, extra = [] }) {
  // (the key id is not a secret: it names which key, so a rotated one is told apart in the log)
  const pre = preCheck({ headers, key, nowSec });
  if (!pre.ok) return pre;
  const h = headers || {};
  const tsRaw = String(h[SIG_HEADERS.ts]), nonce = String(h[SIG_HEADERS.nonce]), sig = String(h[SIG_HEADERS.sig]);
  const want = signRequest(key.secret, urlPath, tsRaw, nonce, body, extra);
  if (!hexEqual(want, sig)) return { ok: false, why: 'bad-sig' };
  const n = nonces.take(nonce);
  if (n !== 'fresh') return { ok: false, why: n === 'full' ? 'nonce-cache-full' : 'replayed-nonce' };
  return { ok: true };
}

// ---- limits ------------------------------------------------------------------------------------------------------------------------
/** Times in a sliding window (memory only: the per-minute request limit). Replies per hour and publishes per day are counted from the
 *  records themselves (repliesSince, pressesSince), so a restart does not reset them. */
export function createWindow({ ms, max, now = Date.now }) {
  let times = [];
  return { take() { const t = now(); times = times.filter(x => t - x < ms); if (times.length >= max) return false; times.push(t); return true; } };
}

// ---- the state the Hub is told -----------------------------------------------------------------------------------------------------
const MAX_HOPS = 10;
/** The queue entry a record's press became: followed through `replaced_by` (the owner's drawer press of the same thread took it over). */
export function entryOf(record, entries) {
  let id = record && record.entry_id;
  for (let hop = 0; id && hop < MAX_HOPS; hop++) {
    const e = (entries || []).find(x => x && x.id === id);
    if (!e) return null;
    if (e.state !== 'cancelled' || !e.replaced_by) return e;
    id = e.replaced_by;
  }
  return null;
}
/**
 * THE ONE FUNCTION that says what state a reply is in. record: a stored record (or null); page: the page record its thread is on (or
 * null); queue: { entries (blyg-queue view entries), run (the runner's current run: {id, mode, confirm}) }. → a HUB_LINK_STATES value,
 * or 'unknown' when there is no record.
 */
/** An OPEN queue entry for a record's thread, whoever pressed it (the owner may press a Hub-filed draft in the drawer), or null. */
export const openEntryFor = (record, entries) => (record && (entries || []).find(e => e && OPEN_STATES.includes(e.state)
  && e.page_url === record.page_url && (e.thread_id === record.thread_id || (Array.isArray(e.thread_ids) && e.thread_ids.includes(record.thread_id))))) || null;
// (`paused_by`: the post the queue waits on: while its run is being tried again it is publishing; otherwise it waits for the owner. A queued
// post is blocked while the queue is paused on a run.)
const entryState = (e, run, queueState = '') => {
  if (e.state === 'running' && run && run.id && run.id === e.run && run.mode === 'planned' && run.confirm === 'always') return 'awaiting_look';
  if (e.state === 'failed' && e.paused_by) return run && run.id === e.run && RUNNING_MODES.includes(run.mode) ? 'publishing' : 'paused';
  if (e.state === 'queued' && queueState === 'paused_for_run') return 'blocked';
  return ENTRY_TO_LINK[e.state];
};
export function linkStateOf(record, page, queue) {
  if (!record) return 'unknown';
  if (record.step === 'withdrawn' || record.step === 'discarded') return 'cancelled';
  const thread = page && Array.isArray(page.threads) ? page.threads.find(t => t && t.id === record.thread_id) : null;
  const published = !!(thread && thread.blyg_published && thread.blyg_published.at);
  const run = queue && queue.run;
  if (record.step === 'saved') {
    // (a draft pressed elsewhere, in the drawer, or by the Hub before a record write was lost: that entry is its state)
    const open = openEntryFor(record, queue && queue.entries);
    if (open) return entryState(open, run, queue && queue.state);
    // (its filed message gone, or the owner's now: the computer ended it)
    return published ? 'published' : !filedMsgOf(record, thread) ? 'cancelled' : 'saved';
  }
  const e = entryOf(record, queue && queue.entries);
  if (!e) return published ? 'published' : !thread ? 'cancelled' : 'failed';
  return entryState(e, run, queue && queue.state);
}

// ---- the records --------------------------------------------------------------------------------------------------------------------
const RID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const ridOk = rid => typeof rid === 'string' && RID_RE.test(rid);
export const ridTag = rid => String(rid || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 8);
/** The records' file, one value (`store.file`):
 *    ok          read (or missing: a fresh store), written on every change
 *    unreadable  there but not readable JSON or not this shape: kept as it was, never written over; writes are refused (503) so no
 *                rid is ever acted on twice, and status answers `unknown` */
export const RECORD_FILE_STATES = Object.freeze(['ok', 'unreadable']);
const recShapeOk = r => r && typeof r === 'object' && ridOk(r.rid) && RECORD_STEPS.includes(r.step) && typeof r.at === 'string'
  && (r.step === 'withdrawn' || (typeof r.page_url === 'string' && typeof r.thread_id === 'string' && HUB_LINK_INTENTS.includes(r.intent)));
export function createReplyStore({ file, now = () => new Date(), keepDays = 30 }) {
  let file_state = 'ok';
  let recs = new Map();
  const got = readJsonState(file);
  if (got.state === 'unreadable' || (got.state === 'ok' && !(got.value && Array.isArray(got.value.records)))) {
    if (got.state === 'unreadable') warnUnreadable(file, got.error);
    else warnUnreadable(file, new Error('not the shape the hub link writes'));
    file_state = 'unreadable';
  } else if (got.state === 'ok') {
    for (const r of got.value.records) if (recShapeOk(r)) recs.set(r.rid, r);
  }
  const persist = () => {
    if (file_state !== 'ok') throw new Error('hub link records are unreadable: not written');
    // a record older than keepDays is forgotten (the Hub deletes finished replies after 7 days)
    const cut = now().getTime() - keepDays * 86400 * 1000;
    for (const [k, r] of recs) if (new Date(r.at).getTime() < cut) recs.delete(k);
    writeJson(file, { version: 1, records: [...recs.values()] }, { mode: 0o600 });
  };
  // (a withdrawn rid is not a reply: it never counts against a limit)
  const since = (field, ms) => { const t = now().getTime(); return [...recs.values()].filter(r => r.step !== 'withdrawn' && r[field] && t - new Date(r[field]).getTime() < ms).length; };
  return {
    get state() { return file_state; },
    get: rid => recs.get(rid) || null,
    /** a new record (step saved), written at once */
    add(rec) { if (recs.has(rec.rid)) throw new Error('hub link record: rid already kept'); recs.set(rec.rid, { ...rec, step: 'saved' }); persist(); return recs.get(rec.rid); },
    /** a rid cancelled before its reply arrived: remembered as withdrawn (bounded: the oldest withdrawn is forgotten past the cap) */
    // (all or nothing: a withdrawal that cannot be written is not kept, so nothing ever answers `cancelled` for it)
    withdraw(rid) {
      if (recs.has(rid)) throw new Error('hub link record: rid already kept');
      const before = new Map(recs);
      const old = [...recs.values()].filter(r => r.step === 'withdrawn');
      for (const r of old.slice(0, Math.max(0, old.length - HUB_LINK_LIMITS.withdrawnMax + 1))) recs.delete(r.rid);
      recs.set(rid, { rid, step: 'withdrawn', at: now().toISOString() });
      try { persist(); } catch (e) { recs = before; throw e; }
      return recs.get(rid);
    },
    move(rid, to, facts) { const r = recs.get(rid); moveRecord(r, to, facts); persist(); return r; },
    note(rid, facts) { const r = recs.get(rid); Object.assign(r, facts); persist(); return r; },
    repliesSince: ms => since('at', ms),
    pressesSince: ms => since('pressed_at', ms),
  };
}

// ---- the routes --------------------------------------------------------------------------------------------------------------------
const JSON_HEAD = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const answer = (res, status, obj) => res.writeHead(status, JSON_HEAD).end(JSON.stringify(obj));
const isJson = ct => /^application\/json\s*(?:;|$)/i.test(String(ct || ''));
const str = (v, n) => (typeof v === 'string' ? v : '').slice(0, n);
const scrubPaths = t => String(t == null ? '' : t).replace(/(?<![\w:/.-])(?:\/[^\s/"'<>()[\]]+){2,}\/?/g, '<path>');
/** The owner's sentences for a refused reply or press (the Hub shows them as they are). */
export const HUB_LINK_SAY = Object.freeze({
  'not-verified': 'That passage isn’t in the post as published; it may have changed.',
  'checks-off': 'Your computer is set not to check blyg posts, so it could not confirm the passage.',
  'other-post': 'Your computer already keeps a different post at that address.',
  'not-writable': 'Your computer cannot file a reply on that page.',
  'drafts-only': 'Your computer is set to keep replies from the Hub as drafts. Publish it from your computer.',
  'publishes-per-day': `Today’s limit of ${HUB_LINK_LIMITS.publishesPerDay} replies published from the Hub is reached.`,
  'replies-per-hour': `This hour’s limit of ${HUB_LINK_LIMITS.repliesPerHour} replies from the Hub is reached.`,
  'prompts-fixed': 'It is being published now, or is live: its prompts can be changed from the Published view once it is.',
  'not-set-up': 'Publishing is not set up on your computer.',
  'queue-refused': 'Your computer did not queue it.',
  'gone': 'The reply is no longer on your computer.',
  'too-large': `This reply is too long to send to your computer: at most ${HUB_LINK_LIMITS.bodyBytes / 1024} KB of text.`,
  'cancelled': 'This reply was cancelled.',
  'changed-on-computer': 'This draft was changed on your computer; discard it there.',
  'edited-on-computer': 'You changed this passage on your computer; write it again there.',
  'address-unconfirmed': 'This clipping’s address changed when a private part of it was taken out, so it is not published until you confirm the address on your computer (botference clippings check).',
  'unknown-library': 'That book or paper is no longer in your library.',
  'not-in-section': 'That passage is not in the saved text of this section.',
  'not-in-clipping': 'That passage isn’t in the clipping as kept on your computer.',
  'notes-read': 'A passage in this reply was written from your notes, so it waits for you to look at it on your computer before it is published.',
  'cannot-add': 'Your earlier reply can no longer be added to from here (it changed, or another reply went out since). Publish this one as a new post instead.',
  'cannot-add-outside': 'Your earlier reply was edited by hand on your computer, so this is not added to it from here. Publish it as a new post, or discard it.',
  'cannot-add-changed': 'Your earlier reply changed, so this was not added. Publish it as a new post, or discard it.',
  // (drafts published together: why they were not, or why they were given back)
  'stack-changed': CHOSEN_GONE_SAY,
  'not-stackable': 'These drafts cannot be published together: they must be saved drafts on the same post, none of them an addition to an earlier reply.',
  'stack-cancelled': 'The post of these drafts was cancelled, so none of them was published. They are all back as drafts.',
  'stack-pressed': 'One of these drafts is already waiting to be published, so none of them was pressed.',
  // (a Library note's publish: the same codes as a reply added to an earlier post, said in the words of notes: library-notes RELEASE_SAY)
  'release-open': RELEASE_SAY['release-open'],
  'not-added': RELEASE_SAY['not-added'],
  'not-staged': RELEASE_SAY['not-staged'],
  waiting: RELEASE_SAY.waiting,
  'audio-too-large': `The recording is too long to send: at most ${SPEECH_LIMITS.audioBytes} bytes (about 3 minutes).`,
  'not-audio': 'That is not a recording your computer can read (WebM, Ogg or MP4 audio).',
  'image-too-large': `The picture is too large to send: at most ${IMAGE_LIMITS.bytes} bytes.`,
  'not-image': 'That is not a JPEG picture your computer can read.',
  'passages-per-hour': 'Your computer has written as many agent passages for this post as it will in an hour. Try again later.',
});
/** What the computer says when a comment's passage cannot be asked again (library-gap). */
export const LIBRARY_GAP_SAY = Object.freeze({ 'not-yours': 'Only your own comment\u2019s passage can be asked again.', 'edited-on-computer': 'That passage was edited on your computer, so asking again would throw your edit away.',
  'not-now': 'That passage cannot be asked again right now.', 'no-passage': 'There is no such passage.', 'unknown-thread': 'That comment is no longer there.', unknown: 'That book or paper is no longer in your library.', limit: 'Your computer has written as many agent passages for this book or paper as it will in an hour. Try again later.' });


/** THE EDITS' FILE (`hub-link-edits.json`, 0600, atomic): rid → { rid, at, post_id, entry_id, label }, kept 30 days. No state is stored: see editView. */
export function createEditStore({ file, now = () => new Date(), keepDays = 30 }) {
  let recs = {};
  if (file) { const got = readJsonState(file); if (got.state === 'ok' && got.value && typeof got.value === 'object' && !Array.isArray(got.value)) recs = got.value; else if (got.state === 'unreadable') warnUnreadable(file, got.error); }
  const save = () => { if (file) writeJson(file, recs, { mode: 0o600 }); };
  return {
    get: rid => (Object.hasOwn(recs, rid) ? recs[rid] : null),
    add(rec) {
      const cut = now().getTime() - keepDays * 86400 * 1000;
      for (const [k, v] of Object.entries(recs)) if (Date.parse(v.at) < cut) delete recs[k];
      recs[rec.rid] = rec; save();
    },
    since: ms => Object.values(recs).filter(r => Date.parse(r.at) >= now().getTime() - ms).length,
  };
}

/**
 * deps: {
 *   keyDir, repliesFile, now() → Date,
 *   bind({ post, quote }) → Promise<{ verdict: 'verified', url } | { verdict: 'unverified', code, reason }>   (verifyShown, source hub)
 *   bindCompose({ origin }) → { verdict: 'verified', url, compose: true }   (the synthetic page record of stand-alone posts, made or found)
 *   fileReply({ bound, quote, comment }) → { url, thread_id } | { code }   (a thread on the verified page, owner-typed on channel hub-link)
 *   press({ url, thread_id, join?, post?, postVersion?, prompts? }) → Promise<blyg-queue press answer>   (by 'hub-link')
 *   cancel(entry_id) → blyg-queue cancel answer
 *   queue() → { entries, run }        readPage(url) → page | null
 *   log(line), perMinute (tests only: the request limit a minute), statusWaitMs, audioReadMs (tests only)
 * }
 */
export function createHubLink(deps) {
  const clock = () => (deps.now ? deps.now() : new Date());
  const ms = () => clock().getTime();
  const nonces = createNonceCache({ now: ms });
  // (deps.perMinute: the tests' server raises it, so polling a status is not limited; nothing else sets it)
  const perMinute = createWindow({ ms: 60 * 1000, max: Number.isInteger(deps.perMinute) && deps.perMinute > 0 ? deps.perMinute : HUB_LINK_LIMITS.requestsPerMinute, now: ms });
  // (the Library's reading routes have a window of their own: a chapter's figures alone would use up the replies' 30 a minute)
  const libraryWindow = createWindow({ ms: 60 * 1000, max: HUB_LINK_LIMITS.libraryPerMinute, now: ms });
  const store = createReplyStore({ file: deps.repliesFile, now: clock });
  const say = line => { try { (deps.log || (l => process.stderr.write(`hub-link: ${l}\n`)))(line); } catch { /* nowhere */ } };
  const inflight = new Map(); // rid → the promise of the request already acting on it (a second one waits for it)
  // SLOTS HELD by requests still working (verifying a passage, or waiting for the queue): counted with the records, so requests at once
  // cannot all pass a limit that only the finished ones would have reached. Taken before the await, given back when it ends.
  const holding = { replies: 0, presses: 0 };
  // speech is offered when the tools are on this machine (hub-speech SPEECH_GATES); the routes are 404 otherwise
  const speechGate = () => (deps.speech ? deps.speech.gate() : 'off');
  // pictures are offered when the site setting names an image folder (hub-image.mjs createImages); the route is 404 otherwise
  const imageGate = () => (deps.images ? deps.images.gate() : 'off');
  // live dictation for the Hub (hub-live.mjs): on when Cohere is installed here (Council runs the worker)
  const liveGate = () => (typeof deps.liveGate === 'function' ? deps.liveGate() : 'off');
  // the audio bodies being read before their signature can be checked (HUB_LINK_LIMITS.audioReading at once), and how long each may take
  const reading = { n: 0, image: 0 };   // (recordings and pictures are counted apart: a picture never takes a recording's slot, nor says audio)
  const audioReadMs = Number.isInteger(deps.audioReadMs) && deps.audioReadMs > 0 ? deps.audioReadMs : HUB_LINK_LIMITS.audioReadMs;
  const statusWait = Number.isInteger(deps.statusWaitMs) && deps.statusWaitMs > 0 ? deps.statusWaitMs : HUB_LINK_LIMITS.statusWaitMs;
  // a passage left `pending` with no fill running (the companion restarted mid-fill) is failed "interrupted", through the gap's own move
  // function, on the computer's side (deps.settleStale), before a reply's state or text is read
  const settle = rid => {
    const rec = store.get(rid);
    if (!rec || typeof deps.settleStale !== 'function' || !(rec.step === 'saved' || rec.step === 'pressed')) return;
    const page = deps.readPage(rec.page_url);
    const m = filedMsgOf(rec, page && (page.threads || []).find(t => t && t.id === rec.thread_id));
    if (m && (m.gaps || []).some(g => g && g.mode === 'pending')) deps.settleStale({ url: rec.page_url, thread_id: rec.thread_id, ts: m.ts });
  };
  const holdReply = () => { let held = true; holding.replies++; return { give() { if (held) { held = false; holding.replies--; } } }; };

  const stateFor = (rec, q) => {
    const page = rec ? deps.readPage(rec.page_url) : null;
    return { page, state: linkStateOf(rec, page, q) };
  };
  /** What the Hub is told about one rid: its state, and what it shows with it. Nothing else of the page is ever in it. */
  function viewOf(rid, q = deps.queue(), { text = false } = {}) {
    giveBack(rid, q);
    const rec = store.get(rid);
    const { page, state } = stateFor(rec, q);
    const v = { rid, state };
    if (!rec) return v;
    const thread = page && (page.threads || []).find(t => t && t.id === rec.thread_id);
    const first = filedMsgOf(rec, thread);
    const gaps = first && Array.isArray(first.gaps) ? liveGapsOf(first) : [];
    if (gaps.length) v.gaps = { total: gaps.length, written: gaps.filter(g => g.mode !== 'pending').length, failed: gaps.filter(g => g.mode === 'failed').length };
    // the passages' progress, and (asked for) the reply's own text: only while its thread is there and is this record's
    if (first && (rec.step === 'saved' || rec.step === 'pressed')) {
      v.fill = fillOf(gaps);
      if (v.fill === 'failed') v.fill_why = scrubPaths((gaps.find(g => g.mode === 'failed') || {}).reason).slice(0, 300);
      v.text_rev = textRevOf(first);
      { const ts = textStateOf(rec, first); if (ts) v.text_state = ts; }
      // the thread's other messages Publish would include (the Hub shows only the filed one)
      v.extra_messages = (thread.msgs || []).filter(m => m && m !== first && isPublishableMsg(m)).length;
      if (text) { const b = blocksOf(first); v.blocks = b.blocks; if (b.cut) v.text_cut = true; }
    }
    const e = rec.step === 'saved' ? openEntryFor(rec, q.entries) : entryOf(rec, q.entries);
    if (state === 'queued' && e) v.ahead = Number(e.ahead) || 0;
    // (one of several drafts published as one post: how many, so the Hub can say the post is cancelled whole)
    if (e && Array.isArray(e.thread_ids) && e.thread_ids.length > 1) v.together = e.thread_ids.length;
    if (state === 'published') {
      const p = (thread && thread.blyg_published) || {};
      const r = (e && e.result) || {};
      v.address = String(r.address || p.permalink || '');
      v.version = Number(r.version || p.version) || 1;
    }
    // (what the owner may do about it from here: the run's own choices that are safe remotely)
    if (state === 'paused') v.paused = { can: hubChoicesOf(q.run && q.run.can) };
    if (state === 'failed' && e && e.failure && e.failure.say) v.say = scrubPaths(e.failure.say).slice(0, 400);
    // (a passage written from the owner's notes is always looked at on the computer first: the Hub cannot show that it was seen)
    if (state === 'awaiting_look' && e && e.why === 'notes-read') v.say = HUB_LINK_SAY['notes-read'];
    // (a reply sent to be added to an earlier post: which post, and whether it can go there now; nothing else of that post)
    if (rec.add_to && thread && (rec.step === 'saved' || rec.step === 'pressed')) {
      const e = rec.step === 'saved' ? deps.earlierFor({ url: rec.page_url, thread_id: rec.thread_id }) : null;
      const ready = rec.step === 'pressed' || !!(e && e.post && e.post === rec.add_to);
      // (a refusal that no longer holds is cleared: the post can take it now)
      if (rec.step === 'saved' && ready && String(rec.press_refused || '').startsWith('cannot-add')) store.note(rid, { press_refused: '' });
      v.adds_to = { id: rec.add_to, title: e && ready ? String(e.title || '').slice(0, 120) : String(rec.add_title || ''), address: e && ready ? String(e.address || '') : String(rec.add_address || ''),
        state: ready ? 'ready' : 'cannot-add' };
    }
    if (state === 'saved' && rec.press_refused) v.press = { refused: rec.press_refused, say: (rec.target === 'library' && RELEASE_SAY[rec.press_refused]) || HUB_LINK_SAY[rec.press_refused] || '' };
    // (a comment on a book or paper: where it goes, as the Hub asked: the Hub's page words follow it)
    if (rec.target === 'library') v.into = LIBRARY_WHERE.includes(rec.into) ? rec.into : 'comment';
    // (the prompts choice the reply was PRESSED with, said back only once it is pressed: a press that was refused, or given back, says
    // none. A Hub that asked and does not read it here knows it was not taken; one that reads another knows an earlier press won)
    if ((rec.step === 'saved' || rec.step === 'pressed') && PROMPT_MODES.includes(rec.prompts)) v.prompts = rec.prompts;
    return v;
  }
  // ---- EDITS of published posts (hub-posts.mjs): rid → { rid, at, post_id, entry_id, label }. NO mode is kept here: an edit's state is DERIVED from
  // its queue entry through the same entryState/ENTRY_TO_LINK as a reply's (HUB_LINK_STATES), so there is one list and nothing to drift.
  const edits = createEditStore({ file: deps.editsFile || (deps.repliesFile ? deps.repliesFile.replace(/\.json$/, '') + '-edits.json' : ''), now: clock });
  /** An edit as the Hub is told it: { rid, edit: true, state, post_id, label, say?, address?, paused? }. `unknown` when no such edit. */
  function editView(rid, q = deps.queue()) {
    const rec = edits.get(rid);
    if (!rec) return { rid, state: 'unknown' };
    const e = (q.entries || []).find(x => x && x.id === rec.entry_id) || null;
    const v = { rid, edit: true, post_id: rec.post_id, label: rec.label };
    if (!e) return { ...v, state: 'failed', say: 'Your computer no longer has a record of this edit. Look at the post to see whether it went out.' };
    const state = entryState(e, q.run, q.state);
    v.state = state;
    if (state === 'queued') v.ahead = Number(e.ahead) || 0;
    if (state === 'published') v.address = String((e.result && e.result.address) || '');
    if (state === 'paused') v.paused = { can: hubChoicesOf(q.run && q.run.can) };
    if (state === 'failed' && e.failure && e.failure.say) v.say = scrubPaths(e.failure.say).slice(0, 400);
    else if (state === 'failed' && e.failure && e.failure.line) v.say = scrubPaths(e.failure.line).slice(0, 400);
    return v;
  }
  const logState = (rid, what, extra = '') => say(`${ridTag(rid)} ${what}${extra ? ` ${extra}` : ''}`);

  /** AN ADDITION THE QUEUE TOOK OUT (its earlier post could no longer take it when its turn came: blyg-queue cancelled_for
   *  'cannot-add'): nothing was published, so the reply goes back to a saved draft, its day slot given back, said why; the Hub may then
   *  publish it as a new post. */
  function giveBack(rid, q) {
    const rec = store.get(rid);
    if (!rec || rec.step !== 'pressed') return;
    const e = entryOf(rec, q.entries);
    // (drafts pressed together that the queue took out because one of them was gone: EVERY one goes back to a saved draft, said why)
    // (…and the same when the owner cancelled that post, from the Hub or the drawer: the whole post is out, so every draft is a draft again)
    if (e && e.state === 'cancelled' && Array.isArray(e.thread_ids) && e.thread_ids.includes(rec.thread_id)) {
      const why = e.cancelled_for === 'chosen-changed' ? 'stack-changed' : 'stack-cancelled';
      store.move(rid, 'saved', { entry_id: '', pressed_at: '', press_refused: why });
      logState(rid, 'given-back', why);
      return;
    }
    if (!(rec.add_to || rec.target === 'library')) return;
    if (!e || e.state !== 'cancelled' || e.cancelled_for !== 'cannot-add') return;
    store.move(rid, 'saved', { entry_id: '', pressed_at: '', press_refused: 'cannot-add-changed' });
    logState(rid, 'given-back', 'cannot-add');
  }
  /** A press for a saved record: the publish setting, the day's limit, then the queue. Writes the record's step on success. */
  async function pressRecord(rec, key, as = 'as-asked') {
    const refuse = code => { store.note(rec.rid, { press_refused: code }); logState(rec.rid, 'press-refused', code); return code; };
    if (key.publish !== 'one-click') return refuse('drafts-only');
    // A COMMENT ON A BOOK OR PAPER the owner chose to publish (`into` publish): its words go into the document's running note (a draft entry, always
    // first), and the note's publish is queued as an entry of its own source (blyg-queue pressLibrary): the first time a new post, afterwards a
    // new version of it. A refusal leaves the comment in the note as a draft (`kept`) and says why in the notes' own words.
    if (rec.target === 'library') {
      if (rec.into !== 'publish' || typeof deps.pressLibrary !== 'function') return refuse('not-set-up');
      if (store.pressesSince(86400 * 1000) + holding.presses >= HUB_LINK_LIMITS.publishesPerDay) return refuse('publishes-per-day');
      holding.presses++;
      let lr;
      try { lr = await deps.pressLibrary({ library: rec.library, thread_id: rec.thread_id }); } finally { holding.presses--; }
      if (!lr || !lr.ok || !lr.queued) return refuse(lr && lr.code ? lr.code : 'queue-refused');
      store.move(rec.rid, 'pressed', { entry_id: String(lr.queued.id), pressed_at: clock().toISOString(), press_refused: '' });
      logState(rec.rid, 'pressed');
      return '';
    }
    // (a reply to a clipping whose address lost a secret-named parameter: it may name another page now; not until the owner confirms it)
    if (rec.clipping && typeof deps.clippingPublishable === 'function' && !deps.clippingPublishable(rec.clipping)) return refuse('address-unconfirmed');
    // an entry for this thread already open (the owner pressed it in the drawer): never pressed over (it would replace the owner's choices)
    if (openEntryFor(rec, deps.queue().entries)) { logState(rec.rid, 'press-skipped', 'open-entry'); return 'open-entry'; }
    if (store.pressesSince(86400 * 1000) + holding.presses >= HUB_LINK_LIMITS.publishesPerDay) return refuse('publishes-per-day');
    // ADDED TO THE EARLIER POST through the plugin's own path (join 'add'): only while that post is the one the plugin would add to now,
    // and pressed with its id and version, so the run refuses if it changed meanwhile (blyg-run ADD_CHANGED_SAY)
    let add = null;
    if (rec.add_to && as !== 'new') {
      const e = deps.earlierFor({ url: rec.page_url, thread_id: rec.thread_id });
      if (!e || e.post !== rec.add_to) return refuse(e && e.refused === 'outside' ? 'cannot-add-outside' : 'cannot-add');
      add = { join: 'add', post: e.post, postVersion: Number(e.version) || 1, title: String(e.title || '').slice(0, 120), address: String(e.address || '') };
    }
    holding.presses++;
    let r;
    // (`prompts`: the post's prompts choice this press was asked with (promptsAsked: one of PROMPT_MODES, or none): the queue checks it again)
    try { r = await deps.press({ url: rec.page_url, thread_id: rec.thread_id, ...(add ? { join: add.join, post: add.post, postVersion: add.postVersion } : {}), ...(PROMPT_MODES.includes(rec.prompts) ? { prompts: rec.prompts } : {}) }); } finally { holding.presses--; }
    if (!r || !r.ok || !r.queued) return refuse(r && /not set up/i.test(String(r.error || '')) ? 'not-set-up' : 'queue-refused');
    store.move(rec.rid, 'pressed', { entry_id: String(r.queued.id), pressed_at: clock().toISOString(), press_refused: '', ...(add ? { add_title: add.title, add_address: add.address } : { add_to: '' }) });
    logState(rec.rid, 'pressed');
    return '';
  }

  /** SEVERAL SAVED DRAFTS ON ONE POST, PRESSED AS ONE POST: the queue is given ONE press that names every draft's thread (scope chosen), so
   *  the post is one queue entry, one run and one version, and each draft's record points at that entry. All or none: the checks all come
   *  first and nothing is written until the queue has accepted the press; a press the queue refuses leaves every record a saved draft.
   *  `recs`: the records in the order the post will hold them. → '' (pressed) | a refusal code (HUB_LINK_SAY), every record then saved. */
  async function pressStack(recs, key, prompts) {
    const note = code => { for (const r of recs) store.note(r.rid, { press_refused: code }); logState(recs[0].rid, 'press-refused', code); return code; };
    if (key.publish !== 'one-click') return note('drafts-only');
    if (recs.some(r => openEntryFor(r, deps.queue().entries))) { logState(recs[0].rid, 'press-skipped', 'open-entry'); return 'stack-pressed'; }
    if (store.pressesSince(86400 * 1000) + holding.presses >= HUB_LINK_LIMITS.publishesPerDay) return note('publishes-per-day');
    holding.presses++;
    let r;
    try { r = await deps.press({ url: recs[0].page_url, thread_id: recs[0].thread_id, thread_ids: recs.map(x => x.thread_id), ...(PROMPT_MODES.includes(prompts) ? { prompts } : {}) }); } finally { holding.presses--; }
    if (!r || !r.ok || !r.queued) return note(r && r.cancelled_for === 'chosen-changed' ? 'stack-changed' : r && /not set up/i.test(String(r.error || '')) ? 'not-set-up' : 'queue-refused');
    // (one day's slot for the one post: only the first record carries the press time)
    recs.forEach((x, i) => store.move(x.rid, 'pressed', { entry_id: String(r.queued.id), pressed_at: i ? '' : clock().toISOString(), press_refused: '', ...(PROMPT_MODES.includes(prompts) ? { prompts } : {}) }));
    for (const x of recs) logState(x.rid, 'pressed', 'together');
    return '';
  }

  // a reply whose slot is held: verified, filed, recorded, pressed when asked (the caller gives the slot back)
  async function fileOne(rid, data, key, kind, post, quote, comment, slot) {
    // (a clipping: the quote checked against the clipping's own plain text, and the page record for its source made or found)
    const b = kind === 'compose' ? deps.bindCompose({ origin: key.hub_origin })
      : kind === 'library' ? (deps.bindLibrary ? deps.bindLibrary({ key: data.library, section: data.section, quote, start: data.start }) : { verdict: 'unverified', code: 'unknown-library' })
      : kind === 'clipping' ? deps.bindClipping({ id: data.clipping, quote })
      : await deps.bind({ post: { page: post.page.slice(0, 2048), origin: post.origin.slice(0, 2048), id: post.id.slice(0, 64) }, quote });
    if (b.verdict !== 'verified' && b.code === 'unknown-clipping') return { status: 404, body: { ok: false, error: 'unknown clipping' } };
    if (b.verdict !== 'verified' && b.code === 'unknown-library') return { status: 404, body: { ok: false, error: 'unknown library' } };
    // (another request for this rid may have finished while this one was verifying: it is in flight-locked, but be sure)
    if (store.get(rid)) return { status: 200, body: { ok: true, ...viewOf(rid), repeated: true } };
    if (b.verdict !== 'verified') {
      const code = HUB_LINK_SAY[b.code] ? b.code : 'not-verified';
      logState(rid, 'refused', code);
      return { status: 422, body: { ok: false, error: 'refused', rid, state: 'refused', reason: code, say: HUB_LINK_SAY[code] } };
    }
    // where a comment on a book or paper goes (library-notes WHERE): `into`; an older Hub sends the tick as `notes: true`
    const into = kind === 'library' ? (LIBRARY_WHERE.includes(data.into) ? data.into : data.notes === true ? 'notes' : 'comment') : '';
    const filed = deps.fileReply({ bound: b, quote, comment, notes: into === 'notes', into });
    if (!filed || !filed.thread_id) {
      const code = (filed && HUB_LINK_SAY[filed.code]) ? filed.code : 'not-writable';
      logState(rid, 'refused', code);
      return { status: 422, body: { ok: false, error: 'refused', rid, state: 'refused', reason: code, say: HUB_LINK_SAY[code] } };
    }
    store.add({ rid, at: clock().toISOString(), intent: data.intent, page_url: filed.url, thread_id: filed.thread_id, entry_id: '', pressed_at: '', press_refused: '',
      msg_ts: String(filed.ts || ''), text_hash: textHashOf(comment), add_to: typeof data.add_to === 'string' ? data.add_to : '',
      target: kind, prompts: promptsAsked(data).prompts || '', ...(kind === 'library' ? { into } : {}),
      ...(kind === 'compose' ? {} : kind === 'library' ? { library: String(data.library) } : kind === 'clipping' ? { clipping: String(b.clipping) } : { post: { origin: String(b.origin || ''), id: String(b.id || ''), version: Number(b.version) || 0 } }) });
    slot.give();   // (the record counts itself from here)
    logState(rid, 'saved');
    if (data.intent === 'publish') await pressRecord(store.get(rid), key);
    return { status: 200, body: { ok: true, ...viewOf(rid) } };
  }

  async function pausedAction(data, action) {
    const rid = data.rid;
    if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid required' } };
    if (edits.get(rid)) {
      const ev = editView(rid);
      if (ev.state !== 'paused') return { status: 409, body: { ok: false, error: 'not paused', ...ev } };
      const r = typeof deps.runAction === 'function' ? await deps.runAction({ entry: edits.get(rid).entry_id, action }) : { ok: false, status: 409, error: 'not available' };
      logState(rid, action, r && r.ok ? '' : 'refused');
      if (!r || !r.ok) return { status: 409, body: { ok: false, error: 'it cannot be done from here', say: scrubPaths(String((r && r.error) || '')).slice(0, 300), ...editView(rid) } };
      return { status: 200, body: { ok: true, ...editView(rid) } };
    }
    const rec = store.get(rid);
    if (!rec) return { status: 404, body: { ok: false, error: 'unknown rid', rid, state: 'unknown' } };
    const q = deps.queue();
    const v = viewOf(rid, q);
    const e = rec.step === 'pressed' ? entryOf(rec, q.entries) : openEntryFor(rec, q.entries) || null;
    if (v.state !== 'paused' || !e) return { status: 409, body: { ok: false, error: 'not paused', ...v } };
    const r = typeof deps.runAction === 'function' ? await deps.runAction({ entry: e.id, action }) : { ok: false, status: 409, error: 'not available' };
    logState(rid, action, r && r.ok ? '' : 'refused');
    if (!r || !r.ok) return { status: 409, body: { ok: false, error: 'it cannot be done from here', say: scrubPaths(String((r && r.error) || '')).slice(0, 300), ...viewOf(rid) } };
    return { status: 200, body: { ok: true, ...viewOf(rid) } };
  }

  // (each answers { status, body }; a rid in flight is waited for, so two copies of one request do the work once)
  const routes = {
    async ping(_data, key) { return { status: 200, body: { ok: true, version: HUB_LINK_VERSION, publish: key.publish, key_id: key.key_id, speech: speechGate(), images: imageGate(), live: liveGate() } }; },

    // ---- speech: a job, answered at once; the recording is in the job only (hub-speech.mjs) ----
    async 'transcribe-claude'(audio, _key, container) {
      const r = deps.speech.submit({ audio, container, engine: 'claude-code' });
      return r.ok ? { status: 200, body: { ok: true, job: r.job, state: 'pending' } } : { status: r.status, body: { ok: false, error: r.error, ...(r.limit ? { limit: r.limit } : {}) } };
    },
    async transcribe(audio, _key, container) {
      const r = deps.speech.submit({ audio, container });
      if (!r.ok) return { status: r.status, body: { ok: false, error: r.error, ...(r.limit ? { limit: r.limit } : {}) } };
      return { status: 200, body: { ok: true, job: r.job, state: 'pending' } };
    },
    // ---- a picture: the bytes are filtered and saved in the site's image folder; the answer is the address to put in the markdown ----
    async image(bytes) {
      const r = deps.images.save(bytes);
      if (!r.ok) return { status: r.status, body: { ok: false, error: r.error, ...(r.limit ? { limit: r.limit } : {}) } };
      return { status: 200, body: { ok: true, path: r.path, bytes: r.size, stripped: r.stripped } };
    },
    // WHAT A NEW REPLY TO THIS BLYG POST CAN BE ADDED TO: the plugin's own answer (0 or 1 post: the newest published from the post's
    // page, while it can take a comment). Public facts only: its id, address, title, first date, version.
    async earlier(data) {
      if (data.post !== undefined && data.clipping !== undefined) return { status: 400, body: { ok: false, error: 'post or clipping, not both' } };
      if (data.clipping !== undefined) {
        if (!(typeof data.clipping === 'string' && CLIPPING_ID_RE.test(data.clipping))) return { status: 400, body: { ok: false, error: 'clipping must be an id from clippings' } };
        const got = deps.earlierForClipping(data.clipping);
        if (!got) return { status: 404, body: { ok: false, error: 'unknown clipping' } };
        return { status: 200, body: { ok: true, earlier: earlierView(got) } };
      }
      const p = data.post && typeof data.post === 'object' ? data.post : null;
      if (!p || typeof p.page !== 'string' || typeof p.origin !== 'string' || typeof p.id !== 'string') return { status: 400, body: { ok: false, error: 'post {page, origin, id} required' } };
      return { status: 200, body: { ok: true, earlier: earlierView(deps.earlier({ page: p.page.slice(0, 2048), origin: p.origin.slice(0, 2048), id: p.id.slice(0, 64) })) } };
    },
    // ---- the owner's clippings: read only, the allow-list only (clippings.mjs); no records touched ----
    async clippings() {
      return { status: 200, body: { ok: true, collections: deps.clippings ? deps.clippings() : [] } };
    },
    async clipping(data) {
      if (!(typeof data.id === 'string' && CLIPPING_ID_RE.test(data.id))) return { status: 400, body: { ok: false, error: 'id must be a clipping id' } };
      const c = deps.clipping ? deps.clipping(data.id) : null;
      if (!c) return { status: 404, body: { ok: false, error: 'unknown clipping' } };
      const sp = c.splitInfo || null;
      let page = data.page === undefined ? 1 : data.page;
      let at = null;
      // an older place or a whole-text offset is turned into the part it is in under the split in force now
      if (sp && (data.at !== undefined || data.place !== undefined)) {
        const w = data.at !== undefined ? (Number.isInteger(data.at) && data.at >= 0 ? data.at : null) : (data.place && typeof data.place === 'object' ? placeWhole(c, data.place) : null);
        if (w === null) return { status: 400, body: { ok: false, error: 'at must be a whole number from 0, or place { page, p, f }' } };
        const where = partAt(sp, w);
        page = where.part; at = w;
      }
      if (!Number.isInteger(page) || page < 1) return { status: 400, body: { ok: false, error: 'page must be a whole number from 1' } };
      // (the pages are the body's, front matter already off: a page's text never strips a front-matter-shaped block of its own)
      const pages = Array.isArray(c.pages) ? c.pages : pagesOf(c.body);
      if (page > pages.length) return { status: 400, body: { ok: false, error: `page must be 1 to ${pages.length}` } };
      const split = sp ? { split: sp.split, ...(sp.source ? { heading_source: sp.source } : {}), part_title: sp.parts[page - 1].title, part_start: sp.parts[page - 1].start, prev_title: page > 1 ? sp.parts[page - 2].title : '', next_title: page < sp.parts.length ? sp.parts[page].title : '',
        toc: contentsOf(sp).slice(0, 200).map(e => ({ t: e.t, p: e.p, subs: e.subs.slice(0, 60) })), ...(at === null ? {} : { at }) } : {};
      return { status: 200, body: { ok: true, ...c.facts, page, pages: pages.length, markdown: pages[page - 1], text: sp ? sp.parts[page - 1].text : bodyText(pages[page - 1]),
        // (the notes this part's footnote marks refer to, written elsewhere in the essay: beside the part, never in its text)
        footnotes: footnotesFor(pages[page - 1], typeof c.body === 'string' ? c.body : pages.join('\n\n')), ...split } };
    },
    // ---- paste a link: a job, answered at once (clip.mjs); it touches no reply record ----
    async clip(data) {
      if (typeof data.url !== 'string') return { status: 400, body: { ok: false, error: 'url must be a web address' } };
      const r = deps.clipper ? deps.clipper.submit(data.url) : { ok: false, status: 404, error: 'not found' };
      if (!r.ok) return { status: r.status, body: { ok: false, error: r.error, say: CLIP_FAILURES[r.error] || '' } };
      const { ok: _ok, ...view } = r;
      return { status: 200, body: { ok: true, ...view } };
    },
    async 'clip-job'(data) {
      const id = typeof data.job === 'string' && /^[0-9a-f]{24}$/.test(data.job) ? data.job : '';
      if (!id) return { status: 400, body: { ok: false, error: 'job required' } };
      const v = deps.clipper ? deps.clipper.view(id) : null;
      if (!v) return { status: 404, body: { ok: false, error: 'unknown job' } };
      return { status: 200, body: { ok: true, ...v } };
    },
    async 'clip-remove'(data) {
      if (!(typeof data.id === 'string' && CLIPPING_ID_RE.test(data.id))) return { status: 400, body: { ok: false, error: 'id must be a clipping id' } };
      // only an essay on the Not reading shelf can be taken off (the shelf is where "read" now lives)
      if (deps.library && deps.library.shelfOf && deps.library.shelfOf(data.id) !== 'not-reading') return { status: 409, body: { ok: false, error: 'not on Not reading', say: 'Only an essay on Not reading can be removed.' } };
      const r = deps.clipper ? deps.clipper.remove(data.id) : { ok: false, status: 404, error: 'not found' };
      if (!r.ok) return { status: r.status, body: { ok: false, error: r.error, say: CLIP_FAILURES[r.error] || '' } };
      if (deps.library && deps.library.dropBookmarks) deps.library.dropBookmarks(data.id);   // its bookmarks leave with it (library-bookmarks.json)
      return { status: 200, body: { ok: true, removed: r.collections.length } };
    },
    async transcript(data) {
      // (speech off: its routes do not exist; said only after the signature, like every route's answer)
      if (speechGate() !== 'on') return { status: 404, body: { ok: false, error: 'not found' } };
      const id = typeof data.job === 'string' && /^[0-9a-f]{24}$/.test(data.job) ? data.job : '';
      if (!id) return { status: 400, body: { ok: false, error: 'job required' } };
      const v = deps.speech.view(id);
      if (!v) return { status: 404, body: { ok: false, error: 'unknown job' } };
      return { status: 200, body: { ok: true, ...v } };
    },

    // ---- "Library": saved books and papers (hub-library.mjs), read only; no reply record is touched ----
    async library(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      const offset = data.offset === undefined ? 0 : data.offset, limit = data.limit === undefined ? 30 : data.limit;
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) return { status: 400, body: { ok: false, error: 'offset and limit must be whole numbers' } };
      if (data.shelf !== undefined && !LIBRARY_SHELVES.includes(data.shelf)) return { status: 400, body: { ok: false, error: `shelf must be one of ${LIBRARY_SHELVES.join(', ')}` } };
      if (data.kind !== undefined && !LIBRARY_LIST_KINDS.includes(data.kind)) return { status: 400, body: { ok: false, error: `kind must be one of ${LIBRARY_LIST_KINDS.join(', ')}` } };
      if (data.visibility !== undefined && !LIBRARY_VISIBILITIES.includes(data.visibility)) return { status: 400, body: { ok: false, error: `visibility must be one of ${LIBRARY_VISIBILITIES.join(', ')}` } };
      // a list of the marked also says each one's cover: the pictures are made first
      if (data.visibility === 'public' && deps.library.prepareCovers) await deps.library.prepareCovers();
      return { status: 200, body: { ok: true, ...deps.library.list({ offset, limit, ...(data.shelf === undefined ? {} : { shelf: data.shelf }), ...(data.kind === undefined ? {} : { kind: data.kind }), ...(data.visibility === undefined ? {} : { visibility: data.visibility }) }) } };
    },
    async 'library-doc'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key must be a record key from library' } };
      const r = deps.library.doc(data.key);
      return r.code ? { status: 404, body: { ok: false, error: r.code, say: HUB_LINK_SAY['unknown-library'] } } : { status: 200, body: { ok: true, ...r, ...(deps.libraryNotes ? { notes: deps.libraryNotes.status(data.key) } : {}) } };
    },
    async 'library-holding'(data) {
      if (!deps.space) return { status: 404, body: { ok: false, error: 'not found' } };
      const ops = ['plan', 'trim', 'restore', 'trash', 'empty'];
      if (!ops.includes(data.op)) return { status: 400, body: { ok: false, error: `op must be one of ${ops.join(', ')}` } };
      if (data.op === 'trash' || data.op === 'empty') {
        if (data.op === 'empty' && typeof data.dry !== 'boolean') return { status: 400, body: { ok: false, error: 'dry must be true or false' } };
        const r = data.op === 'trash' ? { ok: true, entries: deps.space.trashList() } : deps.space.purge({ dry: data.dry });
        return { status: 200, body: { ...r, ok: true } };
      }
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      const r = deps.space[data.op](data.key);
      return r.code ? { status: r.code === 'unknown' ? 404 : r.code === 'failed' ? 500 : 409, body: { ok: false, error: r.code, say: r.say } } : { status: 200, body: { ...r, ok: true } };
    },
    async 'library-bookmark'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{16})$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      const r = deps.library.bookmark(data.key, { op: data.op, id: data.id, section: data.section, offset: data.offset, label: data.label });
      return r.code ? { status: r.code === 'unknown' || r.code === 'no-such-bookmark' || r.code === 'no-such-section' ? 404 : r.code === 'too-many' ? 409 : 400, body: { ok: false, error: r.code } } : { status: 200, body: { ok: true, bookmarks: r.bookmarks } };
    },
    // the agent passage of the owner's own comment on a book or paper, asked again or with its instruction changed (server.mjs libraryGap)
    async 'library-gap'(data) {
      if (!deps.libraryGap) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key)) || !/^[A-Za-z0-9_-]{1,64}$/.test(String(data.thread_id ?? '')) || typeof data.ts !== 'string' || !data.ts || data.ts.length > 40
        || !/^[A-Za-z0-9_-]{1,64}$/.test(String(data.gap ?? '')) || !['redo', 'edit'].includes(data.action) || (data.action === 'edit' && (typeof data.instruction !== 'string' || data.instruction.length > 2000))) return { status: 400, body: { ok: false, error: 'key, thread_id, ts, gap and action (redo or edit, with an instruction) required' } };
      const r = deps.libraryGap({ key: data.key, thread_id: data.thread_id, ts: data.ts, gap_id: data.gap, action: data.action, instruction: data.instruction });
      if (r.ok) return { status: 200, body: { ok: true } };
      return { status: { unknown: 404, 'unknown-thread': 404, 'no-passage': 404, 'not-yours': 403, 'edited-on-computer': 409, 'not-now': 409, limit: 429, 'bad-instruction': 400 }[r.code] || 400,
        body: { ok: false, error: r.code, say: r.say || LIBRARY_GAP_SAY[r.code] || '', ...(r.code === 'limit' ? { limit: 'passages-per-hour' } : {}) } };
    },
    async 'library-edit'(data) {
      if (!deps.libraryEdit) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key)) || !/^[A-Za-z0-9_-]{1,64}$/.test(String(data.thread_id ?? '')) || typeof data.text !== 'string' || data.text.length > 4000
        || typeof data.ts !== 'string' || !data.ts || data.ts.length > 40) return { status: 400, body: { ok: false, error: 'key, thread_id, ts (the time of the first message) and text (at most 4000 characters) required' } };
      const r = deps.libraryEdit({ key: data.key, thread_id: data.thread_id, text: data.text, ts: data.ts });
      if (r.ok) return { status: 200, body: { ok: true } };
      return { status: { unknown: 404, 'unknown-thread': 404, 'not-yours': 403, 'bad-text': 400, 'has-passage': 409 }[r.code] || 400, body: { ok: false, error: r.code, say: r.say || '' } };
    },
    async 'library-notes'(data) {
      if (!deps.library || !deps.libraryNotes) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      if (data.add === undefined && data.where === undefined && data.title === undefined && data.prompts === undefined) return { status: 200, body: { ok: true, notes: deps.libraryNotes.status(data.key) } };
      if (data.where !== undefined && !LIBRARY_WHERE.includes(data.where)) return { status: 400, body: { ok: false, error: `where must be one of ${LIBRARY_WHERE.join(', ')}` } };
      if (data.title !== undefined && typeof data.title !== 'string') return { status: 400, body: { ok: false, error: 'title must be text' } };
      if (data.prompts !== undefined && !PROMPT_MODES.includes(data.prompts)) return { status: 400, body: { ok: false, error: `prompts must be one of ${PROMPT_MODES.join(', ')}` } };
      if (data.add !== undefined && !['on', 'off'].includes(data.add)) return { status: 400, body: { ok: false, error: 'add must be on or off' } };
      if (data.where !== undefined) { const r = deps.libraryNotes.setWhere(data.key, data.where); if (r.code) return { status: r.code === 'unknown' ? 404 : 400, body: { ok: false, error: r.code } }; }
      if (data.prompts !== undefined) { const r = await deps.libraryNotes.setPrompts(data.key, data.prompts); if (!r.ok) return { status: r.code === 'unknown' ? 404 : r.code === 'not-staged' || r.code === 'release-open' || r.code === 'cannot-add-outside' ? 409 : 400, body: { ok: false, error: r.code, ...(r.say ? { say: r.say } : {}) } }; }
      if (data.add !== undefined) { const r = deps.libraryNotes.setAdd(data.key, data.add); if (r.code) return { status: r.code === 'unknown' ? 404 : 400, body: { ok: false, error: r.code } }; }
      if (data.title !== undefined) { const r = await deps.libraryNotes.setTitle(data.key, data.title); if (!r.ok) return { status: r.code === 'unknown' ? 404 : r.code === 'not-staged' ? 409 : 400, body: { ok: false, error: r.code, ...(r.say ? { say: r.say } : {}) } }; }
      return { status: 200, body: { ok: true, notes: deps.libraryNotes.status(data.key) } };
    },
    async 'library-section'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key)) || !Number.isInteger(data.n) || data.n < 0) return { status: 400, body: { ok: false, error: 'key and n required' } };
      const r = deps.library.section(data.key, data.n);
      return r.code ? { status: 404, body: { ok: false, error: r.code, say: HUB_LINK_SAY['unknown-library'] } } : { status: 200, body: { ok: true, ...r } };
    },
    // the comments on one page of a saved essay (hub-library.mjs clipThreads): read from the page record of its source address, never kept anywhere else
    async 'clipping-threads'(data) {
      if (!deps.library || !deps.library.clipThreads) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.id === 'string' && CLIPPING_ID_RE.test(data.id)) || !Number.isInteger(data.page) || data.page < 1) return { status: 400, body: { ok: false, error: 'id and page required' } };
      const r = deps.library.clipThreads(data.id, data.page);
      return r.code ? { status: 404, body: { ok: false, error: r.code, say: HUB_LINK_SAY['unknown-library'] } } : { status: 200, body: { ok: true, ...r } };
    },
    async 'library-figure'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      if ((data.file === undefined) === (data.page === undefined)) return { status: 400, body: { ok: false, error: 'exactly one of file or page' } };
      const r = deps.library.figure(data.key, data.file !== undefined ? { file: data.file } : { page: data.page });
      return r.code ? { status: r.code === 'too-large' ? 413 : 404, body: { ok: false, error: r.code } } : { status: 200, body: { ok: true, type: r.type, bytes: r.bytes, b64: r.b64 } };
    },
    async figure(data) {
      if (typeof deps.figures !== 'function') return { status: 404, body: { ok: false, error: 'not found' } };
      if (typeof data.path !== 'string' || !(FIGURE_SERVE_PATH_RE.test(data.path) || IMAGE_SERVE_PATH_RE.test(data.path))) return { status: 400, body: { ok: false, error: 'path must be a plot or a picture of this site: assets/plots/<essay>/<file>.html or assets/imgs/<essay>/<file>.svg|png|jpg|webp' } };
      const r = deps.figures(data.path);
      if (!r.ok) return { status: r.status === 413 ? 413 : r.status === 422 ? 422 : r.status === 400 ? 400 : 404, body: { ok: false, error: r.error } };
      // a picture: as it is, in base64 (at most 2 MiB, so under 2.8 MB: no gzip), with its type
      if (r.buf) return { status: 200, body: { ok: true, type: r.type, bytes: r.buf.length, b64: r.buf.toString('base64') } };
      const gz = zlib.gzipSync(r.html, { level: 9 });
      if (gz.length > HUB_LINK_LIMITS.figureGzBytes) return { status: 413, body: { ok: false, error: 'the plot, even compressed, is too large to send to the Hub' } };
      return { status: 200, body: { ok: true, bytes: r.html.length, gz: gz.toString('base64') } };
    },
    async 'library-place'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^[0-9a-f]{40}$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      const r = deps.library.setPlace(data.key, { section: data.section, offset: data.offset });
      return r.code ? { status: r.code === 'unknown' ? 404 : 400, body: { ok: false, error: r.code } } : { status: 200, body: { ok: true } };
    },

    async 'library-shelf'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      // (a book or paper by its record key, or an essay by its clipping id)
      if (!(typeof data.key === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{16})$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      // no shelf asked for: which shelf it is on now
      if (data.shelf === undefined) return deps.library.known(data.key) ? { status: 200, body: { ok: true, shelf: deps.library.shelfOf(data.key) } } : { status: 404, body: { ok: false, error: 'unknown', say: HUB_LINK_SAY['unknown-library'] } };
      const r = deps.library.setShelf(data.key, data.shelf);
      return r.code ? { status: r.code === 'unknown' ? 404 : 400, body: { ok: false, error: r.code, ...(r.code === 'unknown' ? { say: HUB_LINK_SAY['unknown-library'] } : {}) } } : { status: 200, body: { ok: true, shelf: r.shelf } };
    },

    // the public shelf (hub-library.mjs setVisibility): a book, a paper or an essay (a saved web page); no visibility asked: which it is now
    async 'library-visibility'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{16})$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      if (data.visibility === undefined) return deps.library.known(data.key) ? { status: 200, body: { ok: true, visibility: deps.library.visibilityOf(data.key) } } : { status: 404, body: { ok: false, error: 'unknown', say: HUB_LINK_SAY['unknown-library'] } };
      const r = deps.library.setVisibility(data.key, data.visibility);
      return r.code ? { status: r.code === 'unknown' ? 404 : 400, body: { ok: false, error: r.code, ...(r.code === 'unknown' ? { say: HUB_LINK_SAY['unknown-library'] } : r.code === 'no-address' ? { say: 'That page has no web address the shelf can link to (one with a secret taken out of it needs confirming first).' } : {}) } } : { status: 200, body: { ok: true, visibility: r.visibility } };
    },
    // the cover picture of one MARKED book or paper, for the public shelf: the library refuses an unmarked one as it refuses one it does not know
    async 'library-cover'(data) {
      if (!deps.library) return { status: 404, body: { ok: false, error: 'not found' } };
      if (!(typeof data.key === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{16})$/.test(data.key))) return { status: 400, body: { ok: false, error: 'key required' } };
      const r = await deps.library.cover(data.key);
      return r.code ? { status: 404, body: { ok: false, error: r.code } } : { status: 200, body: { ok: true, id: r.id, type: r.type, bytes: r.bytes, b64: r.b64 } };
    },

    // ---- "Published": the owner's posts (hub-posts.mjs), read only; no record is touched ----
    async posts(data) {
      if (!deps.posts) return { status: 404, body: { ok: false, error: 'not found' } };
      const offset = data.offset === undefined ? 0 : data.offset, limit = data.limit === undefined ? POST_LIMITS.page : data.limit;
      if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1) return { status: 400, body: { ok: false, error: 'offset and limit must be whole numbers' } };
      const r = deps.posts.list({ offset, limit });
      if (!r) return { status: 409, body: { ok: false, error: 'not-set-up', say: HUB_LINK_SAY['not-set-up'] } };
      return { status: 200, body: { ok: true, ...r } };
    },
    async post(data) {
      if (!deps.posts) return { status: 404, body: { ok: false, error: 'not found' } };
      if (typeof data.id !== 'string' || !POST_ID_RE.test(data.id)) return { status: 400, body: { ok: false, error: 'id must be a post id' } };
      const r = deps.posts.read(data.id);
      if (!r) return { status: 409, body: { ok: false, error: 'not-set-up', say: HUB_LINK_SAY['not-set-up'] } };
      if (!r.ok) return { status: r.code === 'not-found' ? 404 : 409, body: { ok: false, error: r.code, say: r.say } };
      return { status: 200, body: { ok: true, id: r.id, hash: r.hash, date: r.date, permalink: r.permalink, body: r.body,
        title: r.title.present ? r.title.value : null, has_title: r.title.present } };
    },
    // THE EDIT: the note must still have the hash the Hub loaded; the body (and one-line title) are written into that one note and the
    // edit is queued like a reply (blyg-queue pressNote). Idempotent by rid: a repeat answers the state as it is.
    async edit(data, key) {
      if (!deps.posts || typeof deps.pressNote !== 'function') return { status: 404, body: { ok: false, error: 'not found' } };
      const rid = data.rid;
      if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid must be 8 to 64 letters, digits, - or _' } };
      if (edits.get(rid)) return { status: 200, body: { ok: true, ...editView(rid), repeated: true } };
      if (typeof data.id !== 'string' || !POST_ID_RE.test(data.id)) return { status: 400, body: { ok: false, error: 'id must be a post id' } };
      if (typeof data.hash !== 'string' || !/^[0-9a-f]{64}$/.test(data.hash)) return { status: 400, body: { ok: false, error: 'hash must be the 64-hex hash the post was loaded with' } };
      const refused = (status, error, say) => { logState(rid, 'edit-refused', error); return { status, body: { ok: false, error, state: 'refused', rid, say } }; };
      if (key.publish !== 'one-click') return refused(409, 'drafts-only', HUB_LINK_SAY['drafts-only']);
      const read = deps.posts.read(data.id);
      if (!read) return refused(409, 'not-set-up', HUB_LINK_SAY['not-set-up']);
      if (!read.ok) return refused(read.code === 'not-found' ? 404 : 409, read.code, read.say);
      // THE HASH: what the Hub loaded must be what is on disk now
      if (read.hash !== data.hash) return { status: 409, body: { ok: false, error: 'stale', state: 'refused', rid, say: STALE_SAY } };
      const f = checkFields({ body: data.body, title: data.title, note: data.note }, read.title.present);
      if (!f.ok) return refused(400, f.code, f.say);
      const re = rewriteNote(read.text, { body: f.body, title: f.title });
      if (!re.ok) return refused(409, re.code, EDIT_SAY[re.code] || EDIT_SAY['title-shape']);
      if (re.text === read.text) return refused(409, 'unchanged', UNCHANGED_SAY);
      if (store.pressesSince(86400 * 1000) + edits.since(86400 * 1000) + holding.presses >= HUB_LINK_LIMITS.publishesPerDay) return refused(429, 'publishes-per-day', HUB_LINK_SAY['publishes-per-day']);
      holding.presses++;
      let r;
      try { r = await deps.pressNote({ note: { id: data.id, rel: read.rel, expect_sha: read.hash, body: f.body, title: f.title, changelog: f.note, label: read.label } }); } finally { holding.presses--; }
      if (!r || !r.ok || !r.queued) return refused(409, 'queue-refused', scrubPaths(String((r && r.error) || HUB_LINK_SAY['queue-refused'])).slice(0, 300));
      edits.add({ rid, at: clock().toISOString(), post_id: data.id, entry_id: String(r.queued.id), label: String(read.label || '').slice(0, 90) });
      logState(rid, 'edit-queued');
      return { status: 200, body: { ok: true, ...editView(rid) } };
    },

    // THE PROMPTS CHOICE of a reply, changed after it was filed (the Hub's line under its agent passage): a saved draft takes it into its record; a reply
    // pressed but still waiting in the queue takes it into its entry (blyg-queue setPrompts), so what is published follows it. Running or live: 409.
    async prompts(data) {
      const rid = data.rid;
      if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid required' } };
      if (typeof data.prompts !== 'string' || !PROMPT_MODES.includes(data.prompts)) return { status: 400, body: { ok: false, error: `prompts must be one of ${PROMPT_MODES.join(', ')}` } };
      const rec = store.get(rid);
      if (!rec) return { status: 404, body: { ok: false, error: 'unknown rid', rid, state: 'unknown' } };
      const now = viewOf(rid);
      const no = (error, say) => ({ status: 409, body: { ok: false, error, say, ...now } });
      if (rec.target === 'library') return no('not-changeable', 'The prompts of a comment on a book or paper are chosen for the whole note.');
      { const page = deps.readPage(rec.page_url); const thread = page && (page.threads || []).find(t => t && t.id === rec.thread_id);
        const refusal = shownRefusal(data.prompts, filedMsgOf(rec, thread)); if (refusal) return { status: 400, body: { ok: false, error: refusal, ...now } }; }
      if (rec.step === 'saved' && now.state === 'saved') {
        if ((rec.prompts || '') !== data.prompts) { store.note(rid, { prompts: data.prompts }); logState(rid, 'prompts', data.prompts); }
        return { status: 200, body: { ok: true, ...viewOf(rid) } };
      }
      const e = rec.step === 'pressed' ? entryOf(rec, deps.queue().entries) : null;
      if (!e || typeof deps.setEntryPrompts !== 'function') return no('not-changeable', HUB_LINK_SAY['prompts-fixed']);
      const r = deps.setEntryPrompts({ entry: e.id, prompts: data.prompts });
      if (!r || !r.ok) return no('not-changeable', HUB_LINK_SAY['prompts-fixed']);
      if ((rec.prompts || '') !== data.prompts) store.note(rid, { prompts: data.prompts });
      logState(rid, 'prompts', data.prompts);
      return { status: 200, body: { ok: true, ...viewOf(rid) } };
    },

    // THE PROMPTS OF A PUBLISHED POST, republished on their own (blyg-run startPrompts through the queue's note entry, or a published library note
    // through library-notes republishPrompts): an edit job like `edit`'s, with its rid, status, cancel, retry and forget. Refused, with a sentence and
    // nothing written, when the post is not there, is not committed (edited by hand), already has that choice, or has no agent passage to show.
    async 'prompts-edit'(data, key) {
      if (!deps.posts || typeof deps.posts.readPrompts !== 'function' || typeof deps.pressNote !== 'function') return { status: 404, body: { ok: false, error: 'not found' } };
      const rid = data.rid;
      if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid must be 8 to 64 letters, digits, - or _' } };
      if (edits.get(rid)) return { status: 200, body: { ok: true, ...editView(rid), repeated: true } };
      if (typeof data.id !== 'string' || !POST_ID_RE.test(data.id)) return { status: 400, body: { ok: false, error: 'id must be a post id' } };
      if (typeof data.prompts !== 'string' || !PROMPT_MODES.includes(data.prompts)) return { status: 400, body: { ok: false, error: `prompts must be one of ${PROMPT_MODES.join(', ')}` } };
      const refused = (status, error, say) => { logState(rid, 'edit-refused', error); return { status, body: { ok: false, error, state: 'refused', rid, say } }; };
      if (key.publish !== 'one-click') return refused(409, 'drafts-only', HUB_LINK_SAY['drafts-only']);
      const read = deps.posts.readPrompts(data.id);
      if (!read) return refused(409, 'not-set-up', HUB_LINK_SAY['not-set-up']);
      if (!read.ok) return refused(read.code === 'not-found' ? 404 : 409, read.code, read.say);
      if (read.prompts === data.prompts) return refused(409, 'unchanged', PROMPTS_SAY.unchanged(data.prompts));
      if (data.prompts === 'shown' && !read.agent_text) return refused(409, 'no-agent', PROMPTS_SAY['no-agent']);
      if (store.pressesSince(86400 * 1000) + edits.since(86400 * 1000) + holding.presses >= HUB_LINK_LIMITS.publishesPerDay) return refused(429, 'publishes-per-day', HUB_LINK_SAY['publishes-per-day']);
      holding.presses++;
      let r, label = String(read.label || '').slice(0, 90);
      try {
        const libKey = deps.libraryNotes && typeof deps.libraryNotes.byNoteId === 'function' ? deps.libraryNotes.byNoteId(data.id) : '';
        if (libKey) {
          const lr = await deps.libraryNotes.republishPrompts(libKey, data.prompts);
          if (!lr || !lr.ok) return refused(409, (lr && lr.code) || 'queue-refused', String((lr && lr.say) || HUB_LINK_SAY['queue-refused']).slice(0, 300));
          r = { ok: true, queued: lr.queued };
        } else {
          r = await deps.pressNote({ note: { id: data.id, rel: read.rel, expect_sha: read.hash, body: '', title: null, changelog: promptsChangelog(data.prompts), label: read.label, change: 'prompts', prompts: data.prompts } });
        }
      } finally { holding.presses--; }
      if (!r || !r.ok || !r.queued) return refused(409, 'queue-refused', scrubPaths(String((r && r.error) || HUB_LINK_SAY['queue-refused'])).slice(0, 300));
      edits.add({ rid, at: clock().toISOString(), post_id: data.id, entry_id: String(r.queued.id), label });
      logState(rid, 'prompts-queued', data.prompts);
      return { status: 200, body: { ok: true, ...editView(rid) } };
    },

    async reply(data, key) {
      const rid = data.rid;
      if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid must be 8 to 64 letters, digits, - or _' } };
      const kept = store.get(rid);
      if (kept && kept.step === 'withdrawn') return { status: 409, body: { ok: false, error: 'cancelled', ...viewOf(rid), say: HUB_LINK_SAY.cancelled, repeated: true } };
      if (kept) return { status: 200, body: { ok: true, ...viewOf(rid), repeated: true } };
      // THE TARGET (HUB_LINK_TARGETS): exactly one of a blyg post, an allow-listed clipping, or none (a stand-alone post)
      const t = targetOf(data);
      if (t.error) return { status: 400, body: { ok: false, error: t.error } };
      const kind = t.kind;
      const post = data.post && typeof data.post === 'object' ? data.post : {};
      const quote = kind === 'compose' ? '' : str(data.quote, HUB_LINK_LIMITS.bodyBytes), comment = str(data.comment, HUB_LINK_LIMITS.bodyBytes);
      if (kind !== 'compose' && !quote.trim()) return { status: 400, body: { ok: false, error: 'quote required' } };
      if (!comment.trim()) return { status: 400, body: { ok: false, error: 'comment required' } };
      if (!HUB_LINK_INTENTS.includes(data.intent)) return { status: 400, body: { ok: false, error: 'intent must be publish or draft' } };
      { const pr = promptsAsked(data); const no = pr.error || shownRefusal(pr.prompts, { text: comment }); if (no) return { status: 400, body: { ok: false, error: no } }; }
      if (data.add_to !== undefined && !(typeof data.add_to === 'string' && POST_ID_RE.test(data.add_to))) return { status: 400, body: { ok: false, error: 'add_to must be a post id from earlier' } };
      if (kind === 'post' && (typeof post.page !== 'string' || typeof post.origin !== 'string' || typeof post.id !== 'string')) return { status: 400, body: { ok: false, error: 'post {page, origin, id, version} required' } };
      if (store.repliesSince(3600 * 1000) + holding.replies >= HUB_LINK_LIMITS.repliesPerHour) {
        logState(rid, 'limited', 'replies-per-hour');
        return { status: 429, body: { ok: false, error: 'limit', limit: 'replies-per-hour', say: HUB_LINK_SAY['replies-per-hour'] } };
      }
      const slot = holdReply();
      try { return await fileOne(rid, data, key, kind, post, quote, comment, slot); } finally { slot.give(); }
    },

    async status(data) {
      const rids = Array.isArray(data.rids) ? data.rids : null;
      if (!rids || !rids.length || rids.length > HUB_LINK_LIMITS.statusRids || !rids.every(ridOk)) return { status: 400, body: { ok: false, error: `rids: 1 to ${HUB_LINK_LIMITS.statusRids} ids` } };
      const text = data.text === true;
      if (text && rids.length > HUB_LINK_LIMITS.textRids) return { status: 400, body: { ok: false, error: `text: for 1 to ${HUB_LINK_LIMITS.textRids} rids` } };
      // a rid still being filed is waited for (bounded): read now, it would be `unknown`, which the Hub takes for "never arrived"
      const busy = [...new Set(rids)].filter(rid => inflight.has(rid));
      if (busy.length) {
        let timer = null;
        const done = await Promise.race([Promise.allSettled(busy.map(rid => inflight.get(rid))).then(() => true),
          new Promise(r => { timer = setTimeout(() => r(false), statusWait); })]);
        clearTimeout(timer);
        if (!done) return { status: 503, body: { ok: false, error: 'a reply is still being filed; ask again' } };
      }
      for (const rid of new Set(rids)) settle(rid);
      const q = deps.queue();
      return { status: 200, body: { ok: true, replies: [...new Set(rids)].map(rid => (edits.get(rid) ? editView(rid, q) : viewOf(rid, q, { text }))) } };
    },

    async publish(data, key) {
      const rid = data.rid;
      if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid required' } };
      const as = data.as === undefined ? 'as-asked' : data.as;
      if (!HUB_LINK_PUBLISH_AS.includes(as)) return { status: 400, body: { ok: false, error: `as must be one of ${HUB_LINK_PUBLISH_AS.join(', ')}` } };
      const pr = promptsAsked(data);
      if (pr.error) return { status: 400, body: { ok: false, error: pr.error } };
      const rec = store.get(rid);
      if (!rec) return { status: 404, body: { ok: false, error: 'unknown rid', rid, state: 'unknown' } };
      if (rec.step === 'pressed') return { status: 200, body: { ok: true, ...viewOf(rid), repeated: true } };
      const now = viewOf(rid);
      if (now.state !== 'saved') return { status: 409, body: { ok: false, error: 'not a saved reply', ...now } };
      { const page = deps.readPage(rec.page_url); const thread = page && (page.threads || []).find(t => t && t.id === rec.thread_id);
        const no = shownRefusal(pr.prompts || rec.prompts, filedMsgOf(rec, thread)); if (no) return { status: 400, body: { ok: false, error: no, ...now } }; }
      // THIS press's choice (when it carries one) replaces the record's; none sent keeps what the record has (the preview's line changed it)
      if (pr.prompts && (rec.prompts || '') !== pr.prompts) store.note(rid, { prompts: pr.prompts });
      await pressRecord(store.get(rid), key, as);
      return { status: 200, body: { ok: true, ...viewOf(rid) } };
    },

    /** PUBLISH TOGETHER: `{ rids: [rid, …], prompts? }`, two or more saved drafts that answer the SAME post, in the order the post should hold
     *  them (the Hub sends them in the order their passages stand in the post, else the order they were written). One request, one post:
     *  every rid is pressed into one queue entry, or none is. A repeat of a request that was taken answers `repeated`; every answer carries
     *  `together`, the view of each rid in the order sent, so the Hub renews them all from one answer. */
    async 'publish-together'(data, key) {
      const rids = data.rids;
      if (!Array.isArray(rids) || rids.length < 2 || rids.length > NOTE_LIMITS.comments || !rids.every(ridOk) || new Set(rids).size !== rids.length) return { status: 400, body: { ok: false, error: `rids: two to ${NOTE_LIMITS.comments} saved drafts, each once` } };
      const pr = promptsAsked(data);
      if (pr.error) return { status: 400, body: { ok: false, error: pr.error } };
      const recs = rids.map(r => store.get(r));
      if (recs.some(r => !r)) return { status: 404, body: { ok: false, error: 'unknown rid', state: 'unknown' } };
      const views = () => { const q = deps.queue(); return rids.map(r => viewOf(r, q)); };
      // (the request was taken before and its answer was lost: every rid is in the one entry already)
      if (recs.every(r => r.step === 'pressed' && r.entry_id && r.entry_id === recs[0].entry_id)) return { status: 200, body: { ok: true, repeated: true, together: views() } };
      const refuse = (code, error) => ({ status: 409, body: { ok: false, error, reason: code, say: HUB_LINK_SAY[code] || '', together: views() } });
      const now = views();
      // (a draft the owner deleted on the computer is gone: none of them goes)
      if (now.some(v => v.state === 'cancelled')) return refuse('stack-changed', 'a draft is gone');
      if (recs.some(r => r.step !== 'saved') || now.some(v => v.state !== 'saved')) return refuse('not-stackable', 'not saved drafts');
      const same = r => r.target === 'post' && r.post && r.post.origin === recs[0].post.origin && r.post.id === recs[0].post.id && r.page_url === recs[0].page_url;
      if (!recs.every(r => same(r) && !r.add_to)) return refuse('not-stackable', 'not on one post');
      const page = deps.readPage(recs[0].page_url);
      const threads = recs.map(r => page && (page.threads || []).find(t => t && t.id === r.thread_id));
      if (new Set(recs.map(r => r.thread_id)).size !== recs.length || threads.some((t, i) => !t || !filedMsgOf(recs[i], t) || t.blyg_published)) return refuse('stack-changed', 'a draft is gone');
      { const prompts = pr.prompts || (recs.some(r => r.prompts === 'shown') ? 'shown' : '');
        if (prompts === 'shown' && !threads.some((t, i) => liveGapsOf(filedMsgOf(recs[i], t)).length)) return { status: 400, body: { ok: false, error: PROMPTS_NEED_AGENT_SAY, together: views() } };
        const why = await pressStack(recs, key, prompts);
        // (a press the queue or the setting refused leaves every record a saved draft, each view saying why: as one reply's publish does)
        if (why === 'stack-pressed') return refuse(why, 'a draft is already waiting'); }
      return { status: 200, body: { ok: true, together: views() } };
    },

    // ASK AGAIN for one agent passage of a saved draft (its gap: filled, edited or failed → pending), within the page's hourly limit
    async redo(data) {
      const rid = data.rid;
      if (!ridOk(rid) || typeof data.gap !== 'string' || !data.gap) return { status: 400, body: { ok: false, error: 'rid and gap required' } };
      const rec = store.get(rid);
      if (!rec) return { status: 404, body: { ok: false, error: 'unknown rid', rid, state: 'unknown' } };
      const v = viewOf(rid);
      if (rec.step !== 'saved' || v.state !== 'saved') return { status: 409, body: { ok: false, error: 'not a saved draft', ...v } };
      const page = deps.readPage(rec.page_url);
      const thread = page && (page.threads || []).find(t => t && t.id === rec.thread_id);
      settle(rid);
      const mine = filedMsgOf(rec, thread);
      const g = mine && (mine.gaps || []).find(x => x && x.id === data.gap && x.kind !== 'impyrt');
      if (!g) return { status: 404, body: { ok: false, error: 'no such passage', ...v } };
      // (the owner's own edit of a passage is theirs: asking again would throw it away)
      if (g.mode === 'edited-by-reader' || g.mode === 'adopted-by-reader') return { status: 409, body: { ok: false, error: 'edited-on-computer', say: HUB_LINK_SAY['edited-on-computer'], ...v } };
      if (!['filled-by-agent', 'failed'].includes(g.mode)) return { status: 409, body: { ok: false, error: 'that passage cannot be asked again now', ...v } };
      if (!(deps.gapBudget(rec.page_url) > 0)) { logState(rid, 'limited', 'passages-per-hour'); return { status: 429, body: { ok: false, error: 'limit', limit: 'passages-per-hour', say: HUB_LINK_SAY['passages-per-hour'], ...v } }; }
      const r = deps.redoGap({ url: rec.page_url, thread_id: rec.thread_id, ts: mine.ts, gap_id: g.id });
      if (!r || !r.ok) return { status: 409, body: { ok: false, error: 'that passage cannot be asked again now', ...viewOf(rid) } };
      logState(rid, 'redo');
      return { status: 200, body: { ok: true, ...viewOf(rid) } };
    },

    // THE POST THE QUEUE IS PAUSED ON: the owner's Try again, or Forget it (the run's own retry and forget through the queue); a reply that is
    // not that post is answered as it is (409), nothing is done
    async retry(data) { return pausedAction(data, 'retry'); },
    async forget(data) { return pausedAction(data, 'forget'); },

    async cancel(data) {
      const rid = data.rid;
      if (!ridOk(rid)) return { status: 400, body: { ok: false, error: 'rid required' } };
      if (edits.get(rid)) {
        const ev = editView(rid);
        if (!['queued', 'blocked'].includes(ev.state)) return { status: ev.state === 'cancelled' ? 200 : 409, body: { ok: ev.state === 'cancelled', error: 'it can no longer be cancelled', ...ev } };
        const c = deps.cancel(edits.get(rid).entry_id);
        if (!c || !c.ok) return { status: 409, body: { ok: false, error: 'it can no longer be cancelled', ...editView(rid) } };
        logState(rid, 'edit-cancelled');
        return { status: 200, body: { ok: true, ...editView(rid) } };
      }
      const rec = store.get(rid);
      // NEVER SEEN: the reply may still be on its way (the Hub cancels what it is not sure arrived). Remembered as withdrawn, so that
      // reply is refused as cancelled when it comes.
      if (!rec) { store.withdraw(rid); logState(rid, 'withdrawn'); return { status: 200, body: { ok: true, ...viewOf(rid) } }; }
      const v = viewOf(rid);
      if (v.state === 'cancelled') return { status: 200, body: { ok: true, ...v, repeated: true } };
      // A SAVED DRAFT is thrown away: its thread deleted (not one the owner pressed in the drawer: that is theirs, `v.state` says so)
      if (rec.step === 'saved' && v.state === 'saved') {
        const page = deps.readPage(rec.page_url);
        const thread = page && (page.threads || []).find(t => t && t.id === rec.thread_id);
        if (!untouchedSinceFiling(rec, thread)) return { status: 409, body: { ok: false, error: 'changed-on-computer', say: HUB_LINK_SAY['changed-on-computer'], ...v } };
        const d = deps.discard({ url: rec.page_url, thread_id: rec.thread_id, ts: filedMsgOf(rec, thread).ts });
        if (!d || !d.ok) return { status: 409, body: { ok: false, error: 'it could not be thrown away', ...viewOf(rid) } };
        store.move(rid, 'discarded', { discarded_at: clock().toISOString() });
        logState(rid, 'discarded');
        return { status: 200, body: { ok: true, ...viewOf(rid) } };
      }
      const e = entryOf(rec, deps.queue().entries);
      if (rec.step !== 'pressed' || !e) return { status: 409, body: { ok: false, error: 'not in the queue', ...v } };
      const r = deps.cancel(e.id);
      if (!r || !r.ok) return { status: 409, body: { ok: false, error: 'it can no longer be cancelled', ...viewOf(rid) } };
      logState(rid, 'cancelled');
      // (a post of several drafts is cancelled whole: viewOf gives each of its drafts back as a saved draft, said so, as it is read)
      return { status: 200, body: { ok: true, ...viewOf(rid) } };
    },
  };

  // (`deadlineMs`: a body not all read by then is dropped: `late`)
  function readRaw(req, cap, deadlineMs = 0) {
    return new Promise(resolve => {
      const chunks = [];
      let size = 0, over = false;
      const timer = deadlineMs ? setTimeout(() => { if (!over) { over = true; resolve({ late: true }); } }, deadlineMs) : null;
      const done = v => { if (timer) clearTimeout(timer); resolve(v); };
      req.on('data', c => { if (over) return; size += c.length; if (size > cap) { over = true; done({ over: true }); return; } chunks.push(c); });
      req.on('end', () => { if (!over) { over = true; done({ body: Buffer.concat(chunks) }); } });
      req.on('error', () => { if (!over) { over = true; done({ over: true }); } });
    });
  }

  // The two routes whose body is not JSON (`body` in HUB_LINK_ROUTES): what each takes, one table.
  //   audio  a recording (speech): its type on AUDIO_TYPES, at most SPEECH_LIMITS.audioBytes, the container its first bytes show
  //   image  a picture: exactly image/jpeg, at most IMAGE_LIMITS.bytes, the first bytes of a JPEG
  const BINARY = {
    audio: { cap: SPEECH_LIMITS.audioBytes, kind: 'audio', typeRefusal: 'audio-type', containerOf: t => audioTypeOf(t), sniff: sniffAudio, on: () => speechGate() === 'on', notSay: 'not-audio', bigSay: 'audio-too-large' },
    image: { cap: IMAGE_LIMITS.bytes, kind: 'image', typeRefusal: 'image-type', containerOf: t => (String(t).trim().toLowerCase() === IMAGE_TYPE ? 'jpeg' : ''), sniff: b => (startsLikeJpeg(b) ? 'jpeg' : ''), on: () => imageGate() === 'on', notSay: 'not-image', bigSay: 'image-too-large' },
  };
  /** A recording or a picture: its type on the allow-list, its size under the cap, its type and length signed with its bytes, its first
   *  bytes the container its type names. The bytes go to the job (or the image folder) and nowhere else. */
  async function handleAudio(req, res, url, name, key, refuse) {
    const spec = BINARY[HUB_LINK_ROUTES[name].body];
    // BEFORE ANY BYTE IS READ: the headers' form, the key id and the time (the same 401 whether speech is on or off)
    const pre = preCheck({ headers: req.headers, key, nowSec: Math.floor(ms() / 1000) });
    if (!pre.ok) { req.resume(); say(`refused ${pre.why}`); res.writeHead(401, { ...JSON_HEAD, connection: 'close' }).end(JSON.stringify({ ok: false, error: 'refused' })); try { req.destroy(); } catch { /* gone */ } return; }
    const type = String(req.headers['content-type'] || '');
    const container = spec.containerOf(type);
    if (!container) return refuse(415, spec.typeRefusal);
    const declared = Number(req.headers['content-length']);
    const tooLarge = (close = true) => { say(`refused ${spec.kind}-too-large`); res.writeHead(413, { ...JSON_HEAD, ...(close ? { connection: 'close' } : {}) }).end(JSON.stringify({ ok: false, error: 'too-large', say: HUB_LINK_SAY[spec.bigSay] })); };
    // THE SIGNATURE BEFORE THE BODY: over the body hash and the length the request names (only a key holder reaches a read slot);
    // the body read must then be exactly that length with exactly that hash
    const named = String(req.headers[BODY_HASH_HEADER] || '');
    if (!/^[0-9a-f]{64}$/.test(named) || !Number.isFinite(declared) || declared < 1 || String(declared) !== String(req.headers['content-length']).trim()) {
      req.resume(); say('refused body-hash-header'); res.writeHead(401, { ...JSON_HEAD, connection: 'close' }).end(JSON.stringify({ ok: false, error: 'refused' })); try { req.destroy(); } catch { /* gone */ } return;
    }
    {
      const want = crypto.createHmac('sha256', Buffer.from(String(key.secret), 'base64url'))
        .update(stringToSign(url, String(req.headers[SIG_HEADERS.ts]), String(req.headers[SIG_HEADERS.nonce]), named, [type, String(declared)])).digest('hex');
      const sigOk = hexEqual(want, String(req.headers[SIG_HEADERS.sig]));
      const n = sigOk ? nonces.take(String(req.headers[SIG_HEADERS.nonce])) : '';
      if (!sigOk || n !== 'fresh') { req.resume(); say(`refused ${sigOk ? 'replayed-nonce' : 'bad-sig'}`); res.writeHead(401, { ...JSON_HEAD, connection: 'close' }).end(JSON.stringify({ ok: false, error: 'refused' })); try { req.destroy(); } catch { /* gone */ } return; }
    }
    // (a key holder's body declared too large but not absurdly: the body is drained and thrown away, so the Hub reads the 413 rather than a reset)
    if (Number.isFinite(declared) && declared > spec.cap) {
      if (declared > 2 * spec.cap) { tooLarge(); try { req.destroy(); } catch { /* gone */ } return; }
      req.resume(); return tooLarge(false);
    }
    // AT MOST 2 BODIES are read at once (each from a key holder), each within its deadline
    const slot = spec.kind === 'image' ? 'image' : 'n';
    if (reading[slot] >= HUB_LINK_LIMITS.audioReading) { say(`limited ${spec.kind}-reading`); res.writeHead(429, { ...JSON_HEAD, connection: 'close' }).end(JSON.stringify({ ok: false, error: 'limit', limit: `${spec.kind}-reading` })); try { req.destroy(); } catch { /* gone */ } return; }
    reading[slot]++;
    let got;
    try { got = await readRaw(req, spec.cap, audioReadMs); } finally { reading[slot]--; }
    if (got.late) { say(`refused ${spec.kind}-late`); res.writeHead(408, { ...JSON_HEAD, connection: 'close' }).end(JSON.stringify({ ok: false, error: 'too-slow' })); try { req.destroy(); } catch { /* gone */ } return; }
    if (got.over) { tooLarge(); try { req.destroy(); } catch { /* gone */ } return; }
    if (got.body.length !== declared || bodyHashOf(got.body) !== named) { say('refused body-not-as-signed'); return answer(res, 401, { ok: false, error: 'refused' }); }
    // (speech or images off: said only to a caller that signed)
    if (!spec.on()) return answer(res, 404, { ok: false, error: 'not found' });
    // (a sound or a picture sent in is never a reading route: the ordinary allowance)
    if (!perMinute.take()) { say('limited requests-per-minute'); return answer(res, 429, { ok: false, error: 'limit', limit: 'requests-per-minute' }); }
    if (spec.sniff(got.body) !== container) { say(`refused ${spec.kind}-bytes`); return answer(res, 415, { ok: false, error: spec.notSay, say: HUB_LINK_SAY[spec.notSay] }); }
    try {
      const r = await routes[name](got.body, key, container);
      return answer(res, r.status, r.body);
    } catch { if (!res.headersSent) return answer(res, 500, { ok: false, error: 'internal error' }); }
  }

  /** The one entry point: server.mjs calls it for every URL under /hub-link/, before its own sign-in gate. */
  async function handle(req, res, url) {
    const { gate, key } = readLinkKey(deps.keyDir);
    // OFF (or a broken key file): the routes do not exist
    if (gate !== 'on') { req.resume(); return answer(res, 404, { ok: false, error: 'not found' }); }
    const name = ROUTE_BY_PATH.get(url);
    if (!name) { req.resume(); return answer(res, 404, { ok: false, error: 'not found' }); }
    const refuse = (status, why) => { req.resume(); say(`refused ${why}`); return answer(res, status, { ok: false, error: 'refused' }); };
    if (req.method !== 'POST') return refuse(405, 'method');
    // a browser page always sends an Origin on a POST; the Hub's server never does
    if (req.headers.origin !== undefined) return refuse(403, 'origin-header');
    if (String(req.url || '').includes('?')) return refuse(400, 'query');
    if (HUB_LINK_ROUTES[name].body === 'audio' || HUB_LINK_ROUTES[name].body === 'image') return handleAudio(req, res, url, name, key, refuse);
    if (!isJson(req.headers['content-type'])) return refuse(415, 'content-type');
    const declared = Number(req.headers['content-length']);
    // THE one length limit: the encoded body. Said in a fixed sentence the Hub can show as it is.
    const tooLarge = () => { say('refused too-large'); res.writeHead(413, { ...JSON_HEAD, connection: 'close' }).end(JSON.stringify({ ok: false, error: 'too-large', say: HUB_LINK_SAY['too-large'] })); };
    if (Number.isFinite(declared) && declared > HUB_LINK_LIMITS.bodyBytes) { req.resume(); return tooLarge(); }
    const got = await readRaw(req, HUB_LINK_LIMITS.bodyBytes);
    if (got.over) { tooLarge(); try { req.destroy(); } catch { /* gone */ } return; }
    const v = verifySigned({ headers: req.headers, urlPath: url, body: got.body, key, nowSec: Math.floor(ms() / 1000), nonces });
    if (!v.ok) { say(`refused ${v.why}`); return answer(res, 401, { ok: false, error: 'refused' }); }
    // the Library's reader and the pictures it draws have their own, larger, allowance: a section with many pictures is many requests in a moment
    if (!(READ_ROUTE_NAMES.includes(name) ? libraryWindow : perMinute).take()) { say('limited requests-per-minute'); return answer(res, 429, { ok: false, error: 'limit', limit: 'requests-per-minute' }); }
    let data;
    try { data = JSON.parse(got.body.toString('utf8')); } catch { return answer(res, 400, { ok: false, error: 'not JSON' }); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return answer(res, 400, { ok: false, error: 'not a JSON object' });
    // (status too: with the records unreadable nothing true can be said about any rid, and `unknown` would be read as "not published";
    // speech touches no record)
    if (!['ping', 'transcript', 'earlier', 'clippings', 'clipping', 'clip', 'clip-job', 'clip-remove', 'posts', 'post', ...READ_ROUTE_NAMES].includes(name) && store.state !== 'ok') { say('refused records-unreadable'); return answer(res, 503, { ok: false, error: 'the hub link records on the computer are unreadable' }); }
    const rid = ridOk(data.rid) ? data.rid : '';
    try {
      // one request per rid at a time: a copy arriving while the first works waits for it, then answers from the record
      while (rid && inflight.has(rid)) await inflight.get(rid).catch(() => {});
      const p = routes[name](data, key);
      if (rid) inflight.set(rid, p);
      const r = await p.finally(() => { if (rid && inflight.get(rid) === p) inflight.delete(rid); });
      return answer(res, r.status, r.body);
    } catch (e) {
      say(`${ridTag(rid)} error ${String((e && e.code) || 'internal').slice(0, 30)}`);
      // a rid already recorded (in memory, even when writing it to disk failed) answers its real state with the 500, never nothing
      let v = null;
      try { v = rid && store.get(rid) ? viewOf(rid) : null; } catch { v = null; }
      if (!res.headersSent) return answer(res, 500, { ok: false, error: 'internal error', ...(v || {}) });
    }
  }

  return { handle, viewOf, get records() { return store; } };
}
