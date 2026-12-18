// blyg-queue.mjs — the PUBLISH QUEUE: every press of "Publish as blyg" is accepted at once and published in order, in the
// background, by the one runner (blyg-run.mjs). The queue never runs anything itself: it hands the runner one entry at a time
// and starts the next when the run ends. It lives in a file beside the run record (0600), so a restart finds it.
//
// AN ENTRY'S STATE, named once, held in ONE field (`entry.state`), changed by ONE function (moveEntry) that refuses a move
// ENTRY_MOVES does not list:
//   queued      waiting for the runner (in press order; one the owner asked to look at goes first)
//   filling     its turn came while an agent's passage in it was still being written: it waits for the fill (bounded, FILL_WAIT_MS)
//               and the queue goes on with the next entry; filled → queued again (it is then next), failed or too late → failed
//   needs_look  set aside before anything was written, because the policy forces a look (blyg-run LOOK_FORCED: a comment the post
//               had would be left out, a note changed outside the plugin would be replaced), because the text another thread of the
//               post was last published with cannot be known, or because an earlier post from the same page did not go out
//   running     the runner has it (from the pre-flight until the run ends; with a look promised, that includes waiting at the look)
//   reverifying its publish went out and was uploaded, and only the check of the LIVE site failed (the site's State: verify_failed, often
//               transient): the queue waits (VERIFY_BACKOFF_MS, one wait per try, `retry_at`), then re-runs the same push (the site verifies
//               again), at most VERIFY_TRIES times; verified → published, still failing after the last try → failed (and the queue pauses)
//   giving_up   its run failed where the site certainly published nothing, and the run is being given up (Start over) by the queue:
//               a recorded step, so a stop in the middle is finished (or the queue paused) after a restart
//   published   its run went live
//   failed      its run, or its start, failed (`failure`: what the owner reads)
//   cancelled   the owner cancelled it before it ran (nothing written), or cancelled its run at the look
//
// WHERE THE OWNER IS for an entry, one value set at the press (`entry.presence`, PRESENCES below), never a pair of flags:
//   away           pressed with one click and moved on: a forced look sets it aside before anything is written
//   promised_look  pressed while "see it first" (confirm always) was the setting: it is ALWAYS looked at, whatever the setting says later
//   asked_to_look  the owner opened a post set aside for their look: looked at, and ahead of the others
//
// THE QUEUE'S OWN STATE, one field (`state`), moved only by moveQueue:
//   running           entries are handed to the runner as it becomes free
//   paused_for_run    a run failed where the site may have published (failed or interrupted publish, interrupted_unknown, the site's
//                     abandon failed), or a run the owner is watching failed: nothing more starts until the owner resolves THAT run
//                     (Try again, Forget, Start over); its end resumes the queue
//   paused_for_site   a start was refused for a reason about the site or this machine (a failed pre-flight, a broken setting): the
//                     posts stay queued; the owner's "Try the queue again" (resume) or their next press resumes it
//   paused_for_error  something unexpected went wrong in the queue itself: said to the owner, resumed the same way
//   waiting_for_site  another publish holds the site's lock (a run from the site's own command, say): nothing starts; the queue looks
//                     again every SITE_WAIT_MS and goes back to running by itself when the lock is gone (the owner presses nothing)
//
// WHAT GOES OUT. An entry keeps ONLY the thread(s) it was pressed for, as they were at the press (a later press of the same thread
// replaces it and moves it to the back). When its turn comes it is given the page as it is THEN, with the pressed threads as pressed
// and every other thread of a post taken from what that post was LAST PUBLISHED with (its record), never from the drawer (which may
// hold edits not pressed) nor from an older press. So no entry publishes an older text of a thread than one already published or
// pressed later. An agent's passage still being written is taken from the page when it lands.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { writeJson, readJsonState, warnUnreadable } from './fsjson.mjs';
import { SITE_REFUSALS, RUN_LIVE, RUN_FINISHED, FAILED_MODES, INTERRUPTED_MODES, CONTINUE_FOR, publishedNothing, stepNamed, IllegalMove, EXTENTS, JOINS, settingChangedSay, verifyOnlyFailed, CHOSEN_GONE_SAY } from './blyg-run.mjs';
import { isBlygId, eligibleThread, isStandAlonePage, isPublishedThread, includedMsgs, SCOPES, PROMPT_MODES, withoutQuoteMarks, LIMITS } from './blyg-note.mjs';

export const ENTRY_STATES = Object.freeze(['queued', 'filling', 'needs_look', 'running', 'reverifying', 'giving_up', 'published', 'failed', 'cancelled']);
export const ENTRY_MOVES = Object.freeze({
  queued: Object.freeze(['running', 'filling', 'needs_look', 'cancelled', 'failed']),
  filling: Object.freeze(['queued', 'failed', 'cancelled']),
  needs_look: Object.freeze(['queued', 'running', 'cancelled']),
  // (running → needs_look: a forced look found before anything was written; → queued: the companion stopped before anything was
  // written, or the start was refused for a reason about the site, not the post)
  running: Object.freeze(['published', 'failed', 'giving_up', 'cancelled', 'needs_look', 'queued', 'reverifying']),
  // (reverifying → running: the same push is run again; → reverifying: the owner's own Try again failed at the check once more, a new wait;
  // → published: that check passed; → failed: out of tries, or the run was given up or could not be tried again)
  reverifying: Object.freeze(['running', 'reverifying', 'published', 'failed']),
  giving_up: Object.freeze(['failed']),
  // (the owner's Try again on a run that paused the queue went live after all)
  failed: Object.freeze(['published']),
  published: Object.freeze([]),
  cancelled: Object.freeze([]),
});
/** The states an entry is in while it still counts against the limit (it has not finished). */
export const OPEN_STATES = Object.freeze(['queued', 'filling', 'needs_look', 'running', 'reverifying', 'giving_up']);
/** …and while the owner can still cancel it (nothing of it has been written). */
export const CANCELLABLE = Object.freeze(['queued', 'filling', 'needs_look']);
export const PRESENCES = Object.freeze(['away', 'promised_look', 'asked_to_look']);
/** WHAT AN ENTRY WAS PRESSED FOR, one value set at birth (`entry.source`; absent: thread):
 *    thread  one thread of a page record (every press above), rebuilt from the page when its turn comes
 *    note    an edit of one published note's body from the Hub's "Published" view (pressNote): `entry.note` = { id, rel, expect_sha,
 *            body, title, changelog }; it has no page and no thread, its `page_url` is `note:<blyg id>` so it only ever waits behind
 *            an earlier entry of that same post, and the runner is given blyg-run startNote (the note's hash checked again then)
 *    library the running note of a saved book or paper, published from the Hub's Library (library-notes.mjs release → pressLibrary):
 *            `entry.library` = { key } and nothing of the note itself: the text is asked for when the entry's turn comes (libraryNotes.plan),
 *            so it is the note as it is THEN; its `page_url` is `library-note:<key>`, so it only ever waits behind an earlier entry of the same
 *            note, and the runner is given blyg-run startLibrary. One open entry per note (a second press finds it: the note it will publish
 *            is read when its turn comes, so it carries the second comment too). */
export const ENTRY_SOURCES = Object.freeze(['thread', 'note', 'library']);
/** WHAT A NOTE ENTRY CHANGES, one named value in `entry.note.change` (absent: words):
 *    words    the post's body (and title), as the Hub's edit sheet sent them (`note.body`, `note.title`)
 *    prompts  only the front matter's `blyg_prompts` (`note.prompts`, one of PROMPT_MODES): "Show the prompts" / "Hide the prompts" in the Hub's
 *             Published view; no new version, nobody told (blyg-run startPrompts) */
export const NOTE_CHANGES = Object.freeze(['words', 'prompts']);
export const QUEUE_STATES = Object.freeze(['running', 'paused_for_run', 'paused_for_site', 'paused_for_error', 'waiting_for_site']);
export const QUEUE_MOVES = Object.freeze({
  running: Object.freeze(['paused_for_run', 'paused_for_site', 'paused_for_error', 'waiting_for_site']),
  waiting_for_site: Object.freeze(['running', 'paused_for_error']),
  paused_for_run: Object.freeze(['running', 'paused_for_error']),
  paused_for_site: Object.freeze(['running', 'paused_for_error']),
  paused_for_error: Object.freeze(['running']),
});
/** The pauses the owner lifts with "Try the queue again" (or a press); a run's pause is lifted by resolving that run. */
export const OWNER_RESUMES = Object.freeze(['paused_for_site', 'paused_for_error']);
/** Why an entry needs the owner's look. */
// (notes-read: a passage's agent read the owner's notes, blyg-run LOOK_FORCED: seen on the computer before it is public)
export const NEEDS_LOOK_WHY = Object.freeze(['left-out', 'outside', 'unknown-text', 'earlier-failed', 'notes-read']);
/** How an entry came to the runner, one value set once: `owner` (the press found the runner free and ran it at once, as before the
 *  queue) or `queue` (the queue started it later). */
export const STARTED_BY = Object.freeze(['owner', 'queue']);
/** WHO PRESSED, one value set at the press (`entry.pressed_by`; absent on entries made before it existed: the owner):
 *    owner     the owner's drawer (POST /blyg-publish/start)
 *    hub-link  the owner's hosted Hub, through the signed hub link (hub-link.mjs): the owner is away from this machine, so the press
 *              is ALWAYS queued (never run at once in a dialog nobody is at), its presence is `away` (or `promised_look` under
 *              confirm 'always'), it never lifts a pause, and it may never ask for a look */
export const PRESSED_BY = Object.freeze(['owner', 'hub-link']);
/** Why the QUEUE took an entry out (`entry.cancelled_for`; absent: the owner cancelled it, or a later press replaced it):
 *    cannot-add  a Hub addition whose earlier post, when its turn came, was no longer the post a comment there is added to (gone,
 *                changed by hand, another post since): nothing was written; the hub link gives the reply back as a saved draft
 *    chosen-changed  a post of several chosen drafts (scope chosen) found, when its turn came, that one of them was gone or no longer
 *                publishable: nothing was written, the post was not made; the hub link gives EVERY draft back as saved */
export const CANNOT_ADD_SAY = 'This comment was to be added to your earlier post, but that post is not there to add to now (it did not go out, or it was changed). Nothing was published. Press Publish on the comment again to choose where it goes.';
export const ENTRY_CANCEL_REASONS = Object.freeze(['cannot-add', 'chosen-changed']);
/** The waits before each re-run of a push whose live check failed: three tries over about five minutes (30 s, 90 s, 180 s after the failure). */
export const VERIFY_BACKOFF_MS = Object.freeze([30_000, 90_000, 180_000]);
export const VERIFY_TRIES = VERIFY_BACKOFF_MS.length;
/** What the owner may do about a post whose run paused the queue, from the Hub (the hub link's `retry` and `forget`): the run's own actions,
 *  chosen from those it offers (`retry`: the failed step again, or an interrupted one carried on; `forget`: the run ends here, nothing is
 *  run on the site). Start over (abandon) stays at the computer. */
export const HUB_RUN_ACTIONS = Object.freeze(['retry', 'forget']);
/** Which of those a run offers now (`can` from the publisher's current view): retry is also an interrupted publish carried on. */
export const hubChoicesOf = can => [...((can || []).some(a => a === 'retry' || a === 'continue') ? ['retry'] : []), ...((can || []).includes('forget') ? ['forget'] : [])];
export const QUEUE_MAX = 20;
export const FINISHED_KEPT = 20;
export const FILL_WAIT_MS = 5 * 60 * 1000;
export const FILL_CHECK_MS = 2000;
export const VERIFY_CHECK_MS = 2000;
export const FULL_SAY = `${QUEUE_MAX} posts are already waiting to go out. Wait for one to go out, or cancel one, then press again.`;
export const GONE_SAY = 'That page is no longer kept on the companion, so this post was not published.';
export const FILL_FAILED_SAY = 'An agent’s passage in this post could not be written, so it was not published. Fill it, write it yourself or remove it, then press again.';
export const FILL_LATE_SAY = 'An agent’s passage in this post was still being written after five minutes, so it was not published. Press again once it is filled.';
export const ENTRY_UNREADABLE_SAY = 'This queued post could not be read back after the companion restarted, so it was not published. Press it again.';
export const ENTRY_BROKE_SAY = 'Something went wrong on the companion with this queued post, so it was not published. Press it again.';
const LOCK_SAY = (SITE_REFUSALS.find(r => r.key === 'lock') || {}).say || 'Another publish is under way on your site.';
export const SITE_BUSY_SAY = 'Another publish is under way on your site. Your posts are queued and will go out when it finishes.';
/** How often a queue waiting for the site looks at the site's lock again. */
export const SITE_WAIT_MS = 10000;
export const QUEUE_BROKE_SAY = 'Something went wrong in your publish queue, so it stopped. Your queued posts are kept: press “Try the queue again”.';
export const UNREADABLE_SAY = 'Your queued posts could not be read when the companion started, so they were not published. The file was kept as it was';
/** Where an unreadable queue file was kept, one value (`unreadable.kept`):
 *    moved_aside    renamed to a dated name beside it; the queue writes a fresh file
 *    left_in_place  it could not be moved: it is never written over, so the queue lives in memory only until the companion restarts */
export const UNREADABLE_KEPT = Object.freeze(['moved_aside', 'left_in_place']);
const LEFT_IN_PLACE_SAY = 'It could not be moved aside, so it was left where it is and the queue is kept in memory only until the companion restarts';

const clone = v => JSON.parse(JSON.stringify(v));
const words = (s, n = 10) => String(s || '').replace(/\s+/g, ' ').trim().split(' ').slice(0, n).join(' ').slice(0, 90);
const isStr = v => typeof v === 'string';
// AN ENTRY READ FROM DISK is trusted only after this: every field a run is started from has the shape a press gives it
function entryProblem(e) {
  if (!e || typeof e !== 'object' || !isStr(e.id) || !/^[0-9a-f]{8,32}$/.test(e.id)) return 'id';
  if (!Number.isInteger(e.seq) || !ENTRY_STATES.includes(e.state) || !isStr(e.page_url) || !isStr(e.thread_id)) return 'fields';
  if (!OPEN_STATES.includes(e.state)) return '';   // a finished entry is only shown
  if (!PRESENCES.includes(e.presence)) return 'presence';
  if (e.source !== undefined && !ENTRY_SOURCES.includes(e.source)) return 'source';
  if (e.source === 'note') {
    const n = e.note;
    if (!n || typeof n !== 'object' || !isBlygId(n.id) || !isStr(n.rel) || !n.rel || !/^[0-9a-f]{64}$/.test(n.expect_sha) || !isStr(n.body) || !(n.title === null || isStr(n.title)) || !isStr(n.changelog)
      || !(n.change === undefined || NOTE_CHANGES.includes(n.change)) || (n.change === 'prompts' && !PROMPT_MODES.includes(n.prompts))) return 'note';
    if ((e.state === 'running' || e.state === 'reverifying' || e.state === 'giving_up') && !isStr(e.run_id)) return 'run';
    return '';
  }
  if (e.source === 'library') {
    if (!e.library || typeof e.library !== 'object' || !/^[0-9a-f]{40}$/.test(String(e.library.key))) return 'library';
    if ((e.state === 'running' || e.state === 'reverifying' || e.state === 'giving_up') && !isStr(e.run_id)) return 'run';
    return '';
  }
  const a = e.args;
  if (!a || typeof a !== 'object' || !SCOPES.includes(a.scope) || !EXTENTS.includes(a.extent) || !isStr(a.upto) || (a.extent === 'upto') !== !!a.upto
    || !(a.join === '' || JOINS.includes(a.join)) || !(a.outside === '' || a.outside === 'replace') || !isStr(a.post) || !isStr(a.post_version)
    || (a.scope === 'chosen' ? !(Array.isArray(a.thread_ids) && a.thread_ids.length >= 2 && a.thread_ids.every(isStr) && a.thread_ids.includes(e.thread_id) && a.join === '') : a.thread_ids !== undefined)
    || !(a.prompts === undefined || a.prompts === '' || PROMPT_MODES.includes(a.prompts))) return 'args';
  if (!Array.isArray(e.snapshot) || !e.snapshot.length || !e.snapshot.every(t => t && isStr(t.id) && Array.isArray(t.msgs) && t.msgs.every(m => m && typeof m === 'object'))) return 'snapshot';
  if ((e.state === 'running' || e.state === 'reverifying' || e.state === 'giving_up') && !isStr(e.run_id)) return 'run';
  return '';
}

/**
 * deps: { file, publisher (createPublisher's), readPage(url), confirmNow() → 'never' | 'always' | '' (the setting in force, '' when
 *         not set up), broadcast(ev), log(text) (the companion's log), now() → Date (tests), fillCheckMs, fillWaitMs, max }
 */
export function createQueue(deps) {
  const pub = deps.publisher;
  const clock = () => (deps.now ? deps.now() : new Date());
  const max = deps.max || QUEUE_MAX;
  const backoff = Array.isArray(deps.verifyBackoffMs) ? deps.verifyBackoffMs : VERIFY_BACKOFF_MS;
  const fillWait = deps.fillWaitMs !== undefined ? deps.fillWaitMs : FILL_WAIT_MS;
  const say = text => { try { (deps.log || (t => process.stderr.write(`blyg-queue: ${t}\n`)))(text); } catch { /* nowhere to say it */ } };
  let rec = { state: 'running', paused: null, seq: 0, entries: [] };
  // an unreadable queue file is never written over: it is moved aside under a dated name, the queue starts empty, and the owner is told
  let unreadable = null;
  {
    const got = deps.file ? readJsonState(deps.file) : { state: 'missing' };
    const v = got.state === 'ok' ? got.value : null;
    const shaped = v && typeof v === 'object' && QUEUE_STATES.includes(v.state) && Array.isArray(v.entries) && Number.isInteger(v.seq);
    if (got.state === 'unreadable' || (got.state === 'ok' && !shaped)) {
      const aside = path.join(path.dirname(deps.file), `blyg-publish-queue.unreadable-${clock().toISOString().replace(/[:.]/g, '-')}.json`);
      let kept = 'moved_aside';
      try { fs.renameSync(deps.file, aside); } catch { kept = 'left_in_place'; }
      if (got.state === 'unreadable') warnUnreadable(deps.file, got.error);
      const file = kept === 'moved_aside' ? aside : deps.file;
      unreadable = { kept, file, at: clock().toISOString(), say: `${UNREADABLE_SAY}: ${file}.${kept === 'left_in_place' ? ` ${LEFT_IN_PLACE_SAY}.` : ''}` };
      say(unreadable.say);
    } else if (shaped) {
      rec = { state: v.state, paused: v.paused && typeof v.paused === 'object' ? v.paused : null, seq: v.seq, entries: [] };
      for (const e of v.entries) {
        const bad = entryProblem(e);
        if (!bad) { rec.entries.push(e); continue; }
        // an entry that is not what a press makes is never run: it is shown failed, with a plain sentence, and the queue goes on
        say(`a queued post could not be read back (${bad}): marked failed`);
        rec.entries.push({ id: isStr(e && e.id) && /^[0-9a-f]{8,32}$/.test(e.id) ? e.id : crypto.randomBytes(6).toString('hex'), seq: Number.isInteger(e && e.seq) ? e.seq : ++rec.seq,
          state: 'failed', at: clock().toISOString(), page_url: isStr(e && e.page_url) ? e.page_url : '', thread_id: isStr(e && e.thread_id) ? e.thread_id : '',
          label: isStr(e && e.label) ? e.label.slice(0, 90) : '', page_title: '', presence: 'away', failure: { say: ENTRY_UNREADABLE_SAY } });
      }
      if (rec.state !== 'running' && !(rec.paused && isStr(rec.paused.say))) rec.paused = { say: QUEUE_BROKE_SAY };
    }
  }
  const persist = () => {
    // finished entries are kept for the owner's list (the newest FINISHED_KEPT), open ones always
    const done = rec.entries.filter(e => !OPEN_STATES.includes(e.state));
    if (done.length > FINISHED_KEPT) { const drop = new Set(done.slice(0, done.length - FINISHED_KEPT)); rec.entries = rec.entries.filter(e => !drop.has(e)); }
    if (deps.file && !(unreadable && unreadable.kept === 'left_in_place')) writeJson(deps.file, rec, { mode: 0o600 });
  };
  const announce = () => { try { deps.broadcast({ type: 'blyg-publish', queue: { state: rec.state, open: rec.entries.filter(e => OPEN_STATES.includes(e.state)).length } }); } catch { /* nobody listening */ } };

  /** THE ONE FUNCTION THAT CHANGES AN ENTRY'S STATE. */
  function moveEntry(e, to, facts = {}) {
    if (!ENTRY_STATES.includes(to)) throw new Error(`queue entry: no such state ${String(to).slice(0, 20)}`);
    if (!ENTRY_MOVES[e.state] || !ENTRY_MOVES[e.state].includes(to)) throw new IllegalMove(`queue entry: cannot go from ${e.state} to ${to}`);
    Object.assign(e, facts, { state: to, at: clock().toISOString() });
    if (to !== 'needs_look') delete e.why;
    if (to !== 'filling') delete e.fill_since;
    persist(); announce();
    if (to === 'filling') fillWatch();
    return e;
  }
  /** THE ONE FUNCTION THAT CHANGES THE QUEUE'S STATE. `paused`: { say, run?, entry? } for a pause, what the owner reads and what lifts it. */
  function moveQueue(to, paused = null) {
    if (!QUEUE_STATES.includes(to)) throw new Error(`queue: no such state ${String(to).slice(0, 20)}`);
    if (!QUEUE_MOVES[rec.state].includes(to)) throw new IllegalMove(`queue: cannot go from ${rec.state} to ${to}`);
    rec.state = to;
    rec.paused = to === 'running' ? null : { say: String((paused && paused.say) || ''), run: (paused && paused.run) || '', entry: (paused && paused.entry) || '', at: clock().toISOString() };
    persist(); announce();
  }
  const pauseFor = (to, paused) => { if (rec.state === 'running' || (to === 'paused_for_error' && rec.state !== to)) moveQueue(to, paused); };

  const open = () => rec.entries.filter(e => OPEN_STATES.includes(e.state));
  const runnerBusy = () => RUN_LIVE.includes(pub.book.mode);
  // ANOTHER PUBLISH HOLDS THE SITE (deps.siteBusy(): the site's lock file is there, and the runner here is not the one holding it).
  // holdForSite(): true while it does; a running queue moves to waiting_for_site, and siteWatch moves it back when the lock is gone.
  const siteBusy = () => { try { return !!(deps.siteBusy && deps.siteBusy()); } catch { return false; } };
  let siteTimer = null;
  function siteWatch() {
    if (siteTimer || rec.state !== 'waiting_for_site') return;
    siteTimer = setInterval(() => {
      if (rec.state !== 'waiting_for_site') { clearInterval(siteTimer); siteTimer = null; return; }
      if (siteBusy()) return;
      clearInterval(siteTimer); siteTimer = null;
      moveQueue('running'); soon();
    }, deps.siteWaitMs || SITE_WAIT_MS);
  }
  function holdForSite() {
    if (rec.state === 'waiting_for_site') return true;
    if (rec.state !== 'running' || runnerBusy() || !siteBusy()) return false;
    moveQueue('waiting_for_site', { say: SITE_BUSY_SAY });
    siteWatch();
    return true;
  }
  const sameThread = (e, url, threadId) => e.page_url === url && e.thread_id === threadId;
  // the order the runner takes them in: one the owner asked to look at first, then the rest; each by press (a replaced press is pressed
  // again, so it goes to the back)
  const order = () => rec.entries.filter(e => e.state === 'queued').sort((a, b) => ((a.presence === 'asked_to_look') === (b.presence === 'asked_to_look') ? a.seq - b.seq : a.presence === 'asked_to_look' ? -1 : 1));
  // an entry never overtakes an earlier one from the same page that is set aside, waiting for a fill, or being given up
  const heldBack = e => rec.entries.some(x => x.seq < e.seq && x.page_url === e.page_url && ['needs_look', 'filling', 'giving_up'].includes(x.state));
  const next = () => order().find(e => !heldBack(e)) || null;

  // ---- what was pressed ---------------------------------------------------------------------------------------------------------
  // ONLY the thread(s) the press was for: this thread, and for "this and the ones above" the owner's unpublished threads above it
  function snapshotOf(page, here, scope, threadIds = []) {
    const threads = page.threads || [];
    if (scope === 'chosen') return threadIds.map(n => threads.find(t => t && t.id === n)).filter(Boolean).map(t => ({ id: t.id, msgs: clone(t.msgs || []) }));
    const at = threads.indexOf(here);
    const above = scope === 'above' && !isStandAlonePage(page) ? threads.slice(0, Math.max(0, at)).filter(t => t && eligibleThread(t).ok && !isPublishedThread(t)) : [];
    return [...above, here].map(t => ({ id: t.id, msgs: clone(t.msgs || []) }));
  }
  // the thread's first words, as the post is named by them: a /quote marker line is not a word (nor a message that is only one)
  const labelOf = t => words((t.msgs || []).filter(m => m && m.kind !== 'tools').map(m => withoutQuoteMarks(m.text)).find(x => x.trim()));
  // The page the run is given: as it is now, with the pressed threads as pressed (an agent's passage still pending there takes its state
  // from the page, matched by message and instruction), and the OTHER THREADS OF THE POST THIS ENTRY PUBLISHES (the pressed thread's
  // post, or the post it is added to) with what that post was last published with. Every other thread is passed through as it is on
  // the page (the runner reads no other thread's words: a new post takes only its own, a new version only its post's).
  // → { page } | { park } (a thread of this post whose published text cannot be known) | null (the page is gone)
  const postKey = p => String(p || '').replace(/\/+$/, '');
  function postOfEntry(e, live) {
    const here = (live.threads || []).find(t => t && t.id === e.thread_id);
    if (here && isPublishedThread(here)) return { permalink: postKey(here.blyg_published.permalink) };
    if (e.args.join === 'add' && e.args.post) return { id: String(e.args.post) };
    return null;
  }
  const inPost = (t, post) => !!post && isPublishedThread(t) && (post.permalink ? postKey(t.blyg_published.permalink) === post.permalink
    : postKey(t.blyg_published.permalink).split('/').pop() === post.id);
  function pageFor(e) {
    const live = deps.readPage(e.page_url);
    if (!live) return null;
    const post = postOfEntry(e, live);
    const pressed = new Map(e.snapshot.map(t => [t.id, t]));
    const threads = [];
    for (const t of live.threads || []) {
      if (!t) continue;
      const s = pressed.get(t.id);
      if (s) {
        for (const m of s.msgs) {
          if (!Array.isArray(m.gaps) || !m.gaps.some(g => g && g.mode === 'pending')) continue;
          const lm = (t.msgs || []).find(x => x && String(x.ts) === String(m.ts) && x.author === m.author);
          if (!lm || !Array.isArray(lm.gaps)) continue;
          m.gaps = m.gaps.map(g => (g && g.mode === 'pending' ? (lm.gaps.find(x => x && x.instruction === g.instruction && x.mode !== 'pending') || g) : g));
        }
        threads.push({ ...t, msgs: s.msgs });
      } else if (inPost(t, post)) {
        const msgs = pub.publishedMsgsOf(t);
        if (!msgs) return { park: 'unknown-text', live };
        threads.push({ ...t, msgs });
      } else threads.push(t);
    }
    return { page: { ...live, threads } };
  }
  // the agent's passages an entry's post may hold: in the pressed threads, as included
  function gapsOf(e, page) {
    const pressed = new Set(e.snapshot.map(t => t.id));
    return (page.threads || []).filter(t => pressed.has(t.id))
      .flatMap(t => includedMsgs(t, t.id === e.thread_id && e.args.extent === 'upto' ? e.args.upto : '').flatMap(m => (Array.isArray(m.gaps) ? m.gaps : []).filter(g => g && g.mode !== 'removed')));
  }

  // ---- the runner, fed one entry at a time ----------------------------------------------------------------------------------------
  // (the runner's presence for an entry: the owner moved on, or a look was promised or asked for)
  const presenceFor = e => (e.presence === 'away' ? 'away' : 'asked_to_look');
  async function startEntry(e, p, { drawerText = false } = {}) {
    const id = crypto.randomBytes(8).toString('hex');
    moveEntry(e, 'running', { run_id: id, started_by: 'queue' });
    const a = e.args;
    // (`shown` is the setting in force: the look promised at the press is carried by `presence`, the stricter of the two applying)
    const r = await pub.start({ page: p, threadId: e.thread_id, scope: a.scope, ...(a.scope === 'chosen' ? { threadIds: a.thread_ids } : {}), shown: deps.confirmNow(), join: a.join, post: a.post, postVersion: a.post_version,
      outside: e.presence === 'asked_to_look' ? 'replace' : a.outside, extent: a.extent, upto: a.upto, id, presence: presenceFor(e), drawerText, prompts: a.prompts || '' });
    return settleStart(e, r, id);
  }
  // an entry pressed for a NOTE (pressNote): the runner is given the note edit, nothing else of it is a page's
  async function startNoteEntry(e) {
    const id = crypto.randomBytes(8).toString('hex');
    moveEntry(e, 'running', { run_id: id, started_by: 'queue' });
    const n = e.note;
    if (n.change === 'prompts') return settleStart(e, await pub.startPrompts({ id, rel: n.rel, expectSha: n.expect_sha, prompts: n.prompts, changelog: n.changelog, shown: deps.confirmNow(), presence: presenceFor(e) }), id);
    const r = await pub.startNote({ id, rel: n.rel, expectSha: n.expect_sha, body: n.body, title: n.title, changelog: n.changelog, shown: deps.confirmNow(), presence: presenceFor(e) });
    return settleStart(e, r, id);
  }
  // an entry pressed for a Library note (pressLibrary): the runner is given the note as it is now (libraryNotes.plan); a plan that is refused is
  // handed back as 'cannot-add' (nothing was written: the hub link gives the comment back as saved, said why)
  async function startLibraryEntry(e) {
    const id = crypto.randomBytes(8).toString('hex');
    moveEntry(e, 'running', { run_id: id, started_by: 'queue' });
    const r = await pub.startLibrary({ id, key: e.library.key, shown: deps.confirmNow(), presence: presenceFor(e) });
    if (!r.ok && r.refused) { if (e.state === 'running') moveEntry(e, 'cancelled', { cancelled_for: 'cannot-add' }); return r; }
    return settleStart(e, r, id);
  }
  // how a start that the runner answered is taken, for an entry of any source
  function settleStart(e, r, id) {
    if (r.ok && e.pressed_by === 'hub-link' && pub.log) pub.log.write(id, { ev: 'note', text: 'pressed from the owner\'s Hub (hub link)' });
    if (r.ok) { if (e.state === 'running' && pub.book.run.id === id) reconcile(e); return r; }
    if (e.state !== 'running') return r;
    // a post of chosen drafts that found one of them gone: nothing was written, so none is published and each goes back to a draft
    if (r.cancelled_for === 'chosen-changed' && e.args && e.args.scope === 'chosen') { moveEntry(e, 'cancelled', { cancelled_for: 'chosen-changed' }); return r; }
    if (r.about === 'site' && (siteBusy() || String(r.error || '').includes(LOCK_SAY))) { moveEntry(e, 'queued'); if (rec.state === 'running') { moveQueue('waiting_for_site', { say: SITE_BUSY_SAY }); siteWatch(); } return r; }
    if (r.about === 'site') { moveEntry(e, 'queued'); pauseFor('paused_for_site', { say: String(r.error || '') }); return r; }
    if (r.park || r.outside) moveEntry(e, 'needs_look', { why: NEEDS_LOOK_WHY.includes(r.park) ? r.park : 'outside' });
    else moveEntry(e, 'failed', { failure: { say: String(r.error || '').slice(0, 400) } });
    return r;
  }
  // a post whose turn has come: given to the runner, or waiting for its agent's passage, or set aside, or failed (every way said)
  // A POST THE OWNER ASKED TO LOOK AT is never set aside again: it runs (first in the queue) and stops at the look, where the owner's
  // choice is what proceeds: a comment of the post whose published text is unknown is taken as it is in the drawer now (shown, said),
  // and a note changed outside the plugin is replaced (said; Cancel there puts it back exactly)
  async function turn(e) {
    if (e.source === 'note') { await startNoteEntry(e); return; }
    if (e.source === 'library') { await startLibraryEntry(e); return; }
    const got = pageFor(e);
    if (!got) { moveEntry(e, 'failed', { failure: { say: GONE_SAY } }); return; }
    const asked = e.presence === 'asked_to_look';
    if (got.park && !asked) { moveEntry(e, 'needs_look', { why: got.park }); return; }
    const page = got.park ? got.live : got.page;
    if (gapsOf(e, page).some(g => g.mode === 'pending')) { moveEntry(e, 'filling', { fill_since: clock().toISOString() }); return; }
    // A HUB ADDITION is added to the earlier post AS IT STANDS NOW (an addition pressed while another to the same post was publishing
    // carries the version it saw): the same question the press asked, asked again; the post as it now is, or the entry is taken out
    // (the same for the owner's own press in the drawer: an addition to the page's first post, pressed while that post was still being
    // published, names it; when its turn comes it is added as that post's next version, or it FAILS saying so: never a separate post)
    if (e.args.join === 'add' && typeof pub.earlierPublicOf === 'function') {
      const now = pub.earlierPublicOf({ page, threadId: e.thread_id });
      if (!now || now.post !== e.args.post) {
        if (e.pressed_by === 'hub-link') moveEntry(e, 'cancelled', { cancelled_for: 'cannot-add' });
        else moveEntry(e, 'failed', { failure: { say: CANNOT_ADD_SAY } });
        return;
      }
      e.args.post_version = String(now.version);
    }
    await startEntry(e, page, { drawerText: !!got.park });
  }
  let pumping = Promise.resolve();
  /** Hand the runner the next entry while it is free and the queue runs. One pump at a time, in turn; an error is never swallowed. */
  function pump() {
    pumping = pumping.then(pumpOnce).catch(err => {
      say(`the queue stopped: ${String((err && err.stack) || err).slice(0, 600)}`);
      try { pauseFor('paused_for_error', { say: QUEUE_BROKE_SAY }); } catch { /* already paused */ }
    });
    return pumping;
  }
  async function pumpOnce() {
    for (let guard = 0; guard < 1000; guard++) {
      if (rec.state !== 'running' || runnerBusy() || holdForSite()) return;
      const e = next();
      if (!e) return;
      try { await turn(e); } catch (err) {
        // one entry that throws when it comes up is failed with a plain sentence, and the queue goes on
        say(`a queued post broke when its turn came: ${String((err && err.stack) || err).slice(0, 600)}`);
        if (ENTRY_MOVES[e.state] && ENTRY_MOVES[e.state].includes('failed') && !(e.state === 'running' && RUN_LIVE.includes(pub.book.mode) && pub.book.run.id === e.run_id)) moveEntry(e, 'failed', { failure: { say: ENTRY_BROKE_SAY } });
        else throw err;
      }
    }
  }
  const soon = () => { setImmediate(() => pump()); };

  // ---- an entry waiting for an agent's fill ---------------------------------------------------------------------------------------
  let fillTimer = null;
  function fillWatch() {
    if (fillTimer || !rec.entries.some(e => e.state === 'filling')) return;
    fillTimer = setInterval(() => { try { fillCheck(); } catch (err) { say(`the fill check broke: ${err && err.message}`); pauseFor('paused_for_error', { say: QUEUE_BROKE_SAY }); } }, deps.fillCheckMs || FILL_CHECK_MS);
    if (fillTimer.unref) fillTimer.unref();
  }
  function fillCheck() {
    let any = false;
    for (const e of rec.entries.filter(x => x.state === 'filling')) {
      const got = pageFor(e);
      if (!got) { moveEntry(e, 'failed', { failure: { say: GONE_SAY } }); continue; }
      const gaps = got.page ? gapsOf(e, got.page) : [];
      if (gaps.some(g => g.mode === 'failed')) { moveEntry(e, 'failed', { failure: { say: FILL_FAILED_SAY } }); continue; }
      if (!gaps.some(g => g.mode === 'pending')) { moveEntry(e, 'queued'); any = true; continue; }
      if (clock() - new Date(e.fill_since) > fillWait) moveEntry(e, 'failed', { failure: { say: FILL_LATE_SAY } });
    }
    if (!rec.entries.some(e => e.state === 'filling')) { clearInterval(fillTimer); fillTimer = null; }
    if (any) soon();
  }

  // ---- how a run ended, for its entry -----------------------------------------------------------------------------------------------
  // later entries from the same page wait for the owner when an earlier one did not go out (never overtaking it)
  // (…except a Hub ADDITION to this very post: it waits where it is, held with the pause, and when its turn comes the same question is asked
  // again (turn): the post went live after all, so it is added; it did not, so it is handed back as a saved draft; never a silent new post)
  const addsTo = (x, run) => x.pressed_by === 'hub-link' && x.args && x.args.join === 'add' && !!run.permalink && x.args.post === String(run.permalink).split('/').filter(Boolean).pop();
  const holdSamePage = (e, run) => { for (const x of rec.entries) if (x.seq > e.seq && x.page_url === e.page_url && x.state === 'queued' && !(run && addsTo(x, run))) moveEntry(x, 'needs_look', { why: 'earlier-failed' }); };
  const failureOf = run => ({ step: stepNamed(run.mode), line: String(run.failure_line || ''), quotes: !!run.quotes, mode: run.mode });
  // the owner is watching a run THEY started in the dialog that stops for their look: its failure is theirs to see (Try again offered)
  const watched = (e, run) => e.started_by === 'owner' && run.confirm === 'always';
  function failed(e, run) {
    // ONLY the check of the live site failed: wait, then run the same push again (bounded); the queue goes on being busy with this run
    const tries = e.verify_tries || 0;
    if (verifyOnlyFailed(run) && !watched(e, run) && tries < backoff.length) {
      moveEntry(e, 'reverifying', { failure: failureOf(run), verify_tries: tries, retry_at: new Date(clock().getTime() + backoff[tries]).toISOString() });
      verifyWatch();
      return;
    }
    holdSamePage(e, run);
    if (publishedNothing(run) && !watched(e, run)) {
      // the site certainly published nothing: the run is given up through the owner's own path (Start over), as ONE recorded step
      moveEntry(e, 'giving_up', { failure: failureOf(run) });
      giveUp(e, run);
      return;
    }
    moveEntry(e, 'failed', { failure: failureOf(run) });
    pauseFor('paused_for_run', { run: run.id, entry: e.id, say: '' });
  }
  // ---- an entry waiting to run its push again after a failed live check ----------------------------------------------------------
  let verifyTimer = null;
  function verifyWatch() {
    if (verifyTimer || !rec.entries.some(e => e.state === 'reverifying')) return;
    verifyTimer = setInterval(() => { try { verifyCheck(); } catch (err) { say(`the verify check broke: ${err && err.message}`); pauseFor('paused_for_error', { say: QUEUE_BROKE_SAY }); } }, deps.verifyCheckMs || VERIFY_CHECK_MS);
    if (verifyTimer.unref) verifyTimer.unref();
  }
  function verifyCheck() {
    for (const e of rec.entries.filter(x => x.state === 'reverifying' && !(new Date(x.retry_at) > clock()))) verifyAgain(e);
    if (!rec.entries.some(e => e.state === 'reverifying')) { clearInterval(verifyTimer); verifyTimer = null; }
  }
  /** The wait is over: run the same push again, through the run's own retry (the owner's Try again), once. */
  function verifyAgain(e) {
    const run = pub.book.run;
    // (the owner's own Try again, or Start over, is under way or done: this entry follows that run instead; nothing is started twice)
    if (run && run.id === e.run_id && run.mode !== 'failed_publish') { e.retry_at = new Date(clock().getTime() + 5000).toISOString(); return; }
    if (!run || run.id !== e.run_id) { moveEntry(e, 'failed', { failure: e.failure || { say: ENTRY_BROKE_SAY } }); pauseFor('paused_for_run', { run: e.run_id, entry: e.id, say: '' }); return; }
    moveEntry(e, 'running', { verify_tries: (e.verify_tries || 0) + 1 });
    const r = pub.retry({ id: run.id, token: run.token });
    if (!r || !r.ok) {
      say(`the push could not be run again: ${String(r && r.error).slice(0, 200)}`);
      holdSamePage(e, run);
      moveEntry(e, 'failed', { failure: e.failure || { say: ENTRY_BROKE_SAY } });
      pauseFor('paused_for_run', { run: run.id, entry: e.id, say: '' });
    }
  }
  function giveUp(e, run) {
    setImmediate(async () => {
      let r = null;
      try { r = await pub.abandon({ id: run.id, token: run.token }); } catch (err) { say(`giving a run up broke: ${err && err.message}`); r = null; }
      // (its end, `abandoned`, moves the entry on through onMove; a refusal or a failed abandon pauses the queue on that run)
      if (e.state === 'giving_up' && !(r && r.ok)) {
        moveEntry(e, 'failed');
        pauseFor('paused_for_run', { run: run.id, entry: e.id, say: '' });
      }
    });
  }
  /** Bring an entry in line with its run (a move was announced, or the companion restarted). */
  function reconcile(e) {
    const run = pub.book.run;
    if (!run || run.id !== e.run_id) return;
    if (run.mode === 'published' && (e.state === 'running' || e.state === 'failed' || e.state === 'reverifying')) {
      const p = run.published || {};
      moveEntry(e, 'published', { result: { title: String(p.title || run.title || ''), address: String(p.address || ''), version: Number(p.version || run.version) || 1 } });
    } else if (run.mode === 'cancelled' && e.state === 'running') moveEntry(e, 'cancelled');
    else if (run.mode === 'abandoned' && e.state === 'giving_up') moveEntry(e, 'failed');
    else if (run.mode === 'abandoned' && (e.state === 'running' || e.state === 'reverifying')) moveEntry(e, 'failed', { failure: { say: String((run.cleanup && run.cleanup.said) || 'This publish was given up.') } });
    else if ((FAILED_MODES.includes(run.mode) || INTERRUPTED_MODES.includes(run.mode) || run.mode === 'abandon_failed') && (e.state === 'running' || e.state === 'reverifying')) failed(e, run);
    else if (run.mode === 'abandon_failed' && (e.state === 'giving_up' || e.state === 'failed')) {
      if (e.state === 'giving_up') moveEntry(e, 'failed');
      pauseFor('paused_for_run', { run: run.id, entry: e.id, say: '' });
    }
  }
  /** Every move of the run (blyg-run deps.onMove). */
  function onMove(run) {
    const e = rec.entries.find(x => x.run_id && x.run_id === run.id);
    try { if (e) reconcile(e); } catch (err) { say(`following a run broke: ${String((err && err.stack) || err).slice(0, 600)}`); pauseFor('paused_for_error', { say: QUEUE_BROKE_SAY }); return; }
    if (RUN_FINISHED.includes(run.mode)) {
      if (rec.state === 'paused_for_run' && rec.paused && rec.paused.run === run.id) moveQueue('running');
      soon();
    }
  }

  // ---- the owner's press ------------------------------------------------------------------------------------------------------------
  /** "Try the queue again": a pause for the site or for an error is lifted (one named action, the owner's). */
  function resume() {
    if (!OWNER_RESUMES.includes(rec.state)) return { ok: false, status: 409, error: rec.state === 'running' ? 'Your publish queue is not paused.' : 'Your publish queue waits for the post that went wrong: open it to try again, start over or forget it.' };
    moveQueue('running');
    soon();
    return { ok: true };
  }
  /**
   * A press of the plane (or Publish version N, Add to earlier post, publish up to here). → today's answer `{ ok, view }` when the
   * runner was free and nothing waited (run at once, as before the queue); else `{ ok, queued: entry view, replaced }` (accepted at
   * once); or a refusal. `look`: the owner opened a post set aside for their look.
   */
  // `prompts`: the post's prompts choice (blyg-note.mjs PROMPT_MODES; '' the default or, for a new version, the post's own), carried
  // with the entry to the run (the drawer's checkbox; the Hub's reply box passes the same field through hub-link.mjs)
  async function press({ page, threadId, threadIds = [], scope, shown, join = '', post = '', postVersion = '', outside = '', extent = 'whole', upto = '', look = false, by = 'owner', prompts = '' }) {
    if (prompts && !PROMPT_MODES.includes(prompts)) return { ok: false, status: 400, error: `prompts must be one of ${PROMPT_MODES.join(', ')}` };
    if (!PRESSED_BY.includes(by)) return { ok: false, status: 400, error: 'no such presser' };
    const away = by === 'hub-link';
    // THE CHOSEN DRAFTS: only the Hub link names them, and only with the scope chosen (two or more, each once, this one among them, no addition)
    const named = Array.isArray(threadIds) ? threadIds.map(String) : [];
    if ((scope === 'chosen') !== (named.length > 0)) return { ok: false, status: 400, error: 'thread_ids go with the scope chosen, and only with it' };
    if (scope === 'chosen') {
      if (!away) return { ok: false, status: 400, error: 'chosen drafts are published from the Hub link only' };
      if (named.length < 2 || named.length > LIMITS.comments || new Set(named).size !== named.length || !named.includes(String(threadId)) || join) return { ok: false, status: 400, error: 'chosen drafts: two or more, each once, this one among them, never added to a post' };
    }
    if (away && look) return { ok: false, status: 400, error: 'a look is asked for at the computer' };
    const inForce = deps.confirmNow();
    // (from the Hub, not set up: refused here; the runner's own refusal would start a run in a dialog nobody is at)
    if (!inForce && away) return { ok: false, status: 409, error: 'Publishing is not set up on your computer.' };
    // not set up (or broken): the runner says why, in its own words, and nothing is queued
    if (!inForce) return pub.start({ page, threadId, scope, shown, join, post, postVersion, outside, extent, upto, prompts });
    if (!SCOPES.includes(scope)) return { ok: false, status: 400, error: 'scope must be one or above' };
    if (!EXTENTS.includes(extent) || (extent === 'upto' ? !upto : !!upto)) return { ok: false, status: 400, error: 'no such extent' };
    if (join && !JOINS.includes(join)) return { ok: false, status: 400, error: 'no such choice' };
    if (outside && outside !== 'replace') return { ok: false, status: 400, error: 'outside must be replace or absent' };
    const here = (page.threads || []).find(t => t && t.id === threadId);
    if (!here) return { ok: false, status: 404, error: 'That thread is not on this page any more.' };
    if (shown !== inForce) return { ok: false, status: 409, error: settingChangedSay(shown, inForce) };
    // (a draft named by a post of chosen drafts that is open (waiting, set aside for a look, running) is in that post, the lead included:
    // it is never pressed again, from the drawer or the Hub, and never "looked at" alone; such a press is REFUSED and the entry stays as it was.
    // The drawer's other choice for a draft the Hub pressed (the latest press replaces it) would shrink the stack, so it is not offered)
    { const inChosen = x => x.page_url === page.url && x.args && x.args.scope === 'chosen' && (x.args.thread_ids || []).includes(threadId);
      const clash = open().find(x => (scope === 'chosen' ? [...named].some(n => sameThread(x, page.url, n) || (x.args && (x.args.thread_ids || []).includes(n))) : inChosen(x)));
      if (clash) return { ok: false, status: 409, error: clash.args && clash.args.scope === 'chosen'
        ? 'This draft is in a post of several drafts that is waiting to be published, so it cannot be published or looked at on its own. Cancel that post from the Hub, or from the queue list here; nothing was changed.'
        : 'One of these drafts is already waiting to be published on its own, so the drafts were not put together. Nothing was changed.' }; }
    if (scope === 'chosen') {
      const found = named.map(n => (page.threads || []).find(t => t && t.id === n));
      if (found.some(t => !t || isPublishedThread(t) || !eligibleThread(t).ok)) return { ok: false, status: 409, error: CHOSEN_GONE_SAY, cancelled_for: 'chosen-changed' };
    }
    // a pause the owner can lift is lifted by their next press (the site may be fixed by now; if not, it pauses again, said again)
    // (…by the owner at the computer: a press from the Hub never lifts one, the owner resolves it where they can see why)
    if (OWNER_RESUMES.includes(rec.state) && !away) moveQueue('running');
    const mineOpen = open().filter(e => sameThread(e, page.url, threadId));
    const args = { scope, ...(scope === 'chosen' ? { thread_ids: named } : {}), join: join || '', post: String(post || ''), post_version: String(postVersion || ''), outside: outside || '', extent, upto: extent === 'upto' ? String(upto) : '', prompts: prompts || '' };
    const presence = look ? 'asked_to_look' : inForce === 'always' ? 'promised_look' : 'away';
    const parkedOne = mineOpen.find(e => e.state === 'needs_look');
    const waiting = rec.entries.some(e => e.state === 'queued');
    // (…unless an earlier post from this page is set aside, waiting for a fill or being given up: this one waits behind it)
    const behind = rec.entries.some(x => x.page_url === page.url && x.thread_id !== threadId && ['needs_look', 'filling', 'giving_up'].includes(x.state));
    // THE RUNNER IS FREE AND NOTHING WAITS: run it at once, as before the queue (the dialog shows what it does, the look included)
    // (a look the owner asked for runs at once whenever the runner is free: they are at the dialog now)
    if (!away && !runnerBusy() && !holdForSite() && rec.state === 'running' && (look || (!waiting && !behind))) {
      const r = await pub.start({ page, threadId, scope, shown, join, post, postVersion, outside, extent, upto, presence: look ? 'asked_to_look' : 'here', prompts });
      if (!r.ok) return r;
      // (a post of this thread set aside for a look is the one now run; anything else of this thread still waiting is replaced by it)
      const e = parkedOne || birth({ page, here, args, presence, state: 'running' });
      for (const x of mineOpen) if (x !== e && CANCELLABLE.includes(x.state)) moveEntry(x, 'cancelled', { replaced_by: e.id });
      if (e.state !== 'running') moveEntry(e, 'running', { args, presence, snapshot: snapshotOf(page, here, scope, named), run_id: r.view.id, started_by: 'owner' });
      else Object.assign(e, { run_id: r.view.id, started_by: 'owner' });
      persist(); reconcile(e); announce();
      return r;
    }
    // THE SAME THREAD, still waiting: its entry takes the latest press (latest wins) and goes to the BACK (a press is a press now);
    // pressed while its own entry runs, a new entry goes behind it (a new version)
    const same = mineOpen.find(e => CANCELLABLE.includes(e.state));
    if (same) {
      Object.assign(same, { args, presence, snapshot: snapshotOf(page, here, scope, named), label: labelOf(here), seq: ++rec.seq, pressed_at: clock().toISOString(), replaced: (same.replaced || 0) + 1, pressed_by: by });
      if (same.state !== 'queued') moveEntry(same, 'queued');
      else { persist(); announce(); }
      soon();
      return { ok: true, queued: viewOf(same), replaced: true };
    }
    if (open().length >= max) return { ok: false, status: 409, error: FULL_SAY };
    const e = birth({ page, here, args, presence, state: 'queued', by });
    soon();
    return { ok: true, queued: viewOf(e), replaced: false };
  }
  /**
   * A NOTE EDIT from the Hub's "Published" view: always queued (the owner is away), behind whatever is running or waiting, never at once.
   * `note`: { id, rel, expect_sha, body, title (null: unchanged), changelog ('' none), label, change? (NOTE_CHANGES), prompts? (change prompts) }. One open edit per post.
   */
  function pressNote({ note }) {
    const inForce = deps.confirmNow();
    if (!inForce) return { ok: false, status: 409, error: 'Publishing is not set up on your computer.' };
    if (open().some(e => e.source === 'note' && e.note.id === note.id)) return { ok: false, status: 409, error: 'An edit of this post is already waiting or being published.' };
    if (open().length >= max) return { ok: false, status: 409, error: FULL_SAY };
    const e = { id: crypto.randomBytes(6).toString('hex'), seq: ++rec.seq, state: 'queued', presence: inForce === 'always' ? 'promised_look' : 'away', pressed_by: 'hub-link',
      at: clock().toISOString(), pressed_at: clock().toISOString(), page_url: `note:${note.id}`, page_title: '', thread_id: 'note', label: words(note.label, 12), kind: 'edit',
      post: '', source: 'note', args: null, snapshot: null, replaced: 0,
      note: { id: note.id, rel: note.rel, expect_sha: note.expect_sha, body: note.body, title: note.title === undefined ? null : note.title, changelog: note.changelog || '',
        ...(note.change === 'prompts' ? { change: 'prompts', prompts: note.prompts } : {}) } };
    rec.entries.push(e);
    persist(); announce();
    soon();
    return { ok: true, queued: viewOf(e) };
  }
  /**
   * THE PUBLISH OF A LIBRARY NOTE (library-notes.mjs release): always queued (the owner is away), behind whatever runs or waits. One open entry
   * per note: a press that finds it still waiting is the same entry (it will read the note when its turn comes, so it carries this comment too);
   * one that finds it running goes behind it. `library`: { key (the record key of the book or paper), label }.
   */
  function pressLibrary({ library }) {
    const inForce = deps.confirmNow();
    if (!inForce) return { ok: false, status: 409, error: 'Publishing is not set up on your computer.' };
    const key = String(library && library.key);
    const waiting = open().find(e => e.source === 'library' && e.library.key === key && CANCELLABLE.includes(e.state));
    if (waiting) return { ok: true, queued: viewOf(waiting), replaced: true };
    if (open().length >= max) return { ok: false, status: 409, error: FULL_SAY };
    const e = { id: crypto.randomBytes(6).toString('hex'), seq: ++rec.seq, state: 'queued', presence: inForce === 'always' ? 'promised_look' : 'away', pressed_by: 'hub-link',
      at: clock().toISOString(), pressed_at: clock().toISOString(), page_url: `library-note:${key}`, page_title: '', thread_id: 'library-note', label: words(library.label, 12), kind: 'new',
      post: '', source: 'library', args: null, snapshot: null, replaced: 0, library: { key } };
    rec.entries.push(e);
    persist(); announce();
    soon();
    return { ok: true, queued: viewOf(e), replaced: false };
  }
  function birth({ page, here, args, presence, state, by = 'owner' }) {
    const e = { id: crypto.randomBytes(6).toString('hex'), seq: ++rec.seq, state, presence, pressed_by: by, at: clock().toISOString(), pressed_at: clock().toISOString(),
      page_url: page.url, page_title: words(page.title, 12), thread_id: here.id, label: labelOf(here), kind: isPublishedThread(here) || args.join === 'add' ? 'edit' : 'new',
      post: isPublishedThread(here) ? String(here.blyg_published.permalink || '') : args.join === 'add' ? String(args.post || '') : '', args, snapshot: snapshotOf(page, here, args.scope, args.thread_ids), replaced: 0 };
    rec.entries.push(e);
    persist(); announce();
    return e;
  }
  /**
   * THE OWNER'S CHOICE ON THE POST THE QUEUE WAITS FOR, from the Hub (HUB_RUN_ACTIONS): the run's own functions, nothing new.
   *   retry   the failed step again (pub.retry), or an interrupted publish carried on (pub.carryOn): the queue stays paused on the run until it ends
   *   forget  the run ends here and nothing is run on the site (pub.forget); its end lifts the pause and the queue carries on
   * Only the entry the queue is paused on, and only an action its run offers now (`can`).
   */
  async function runAction({ entry, action }) {
    if (!HUB_RUN_ACTIONS.includes(action)) return { ok: false, status: 400, error: 'no such choice' };
    const e = rec.entries.find(x => x.id === String(entry || ''));
    if (!e) return { ok: false, status: 404, error: 'That post is not in the queue any more.' };
    const run = pub.book.run;
    if (!e.run_id || !pausedBy(e) || !run || run.id !== e.run_id) return { ok: false, status: 409, error: 'That post is not waiting for you now.' };
    const can = pub.current().can || [];
    const id = run.id, token = run.token;
    if (action === 'forget') return can.includes('forget') ? pub.forget({ id, token }) : { ok: false, status: 409, error: 'This one can only be given up at your computer: open its steps there.' };
    if (FAILED_MODES.includes(run.mode) && can.includes('retry')) return pub.retry({ id, token });
    if (INTERRUPTED_MODES.includes(run.mode) && CONTINUE_FOR[run.mode] && can.includes('continue')) return pub.carryOn({ id, token });
    return { ok: false, status: 409, error: 'This one cannot be tried again from here: open its steps on your computer.' };
  }
  /** THE PROMPTS CHOICE OF A REPLY STILL WAITING (the Hub's line under its agent passage): only a thread entry that has not started (CANCELLABLE), changed
   *  in place, so it keeps its place in the queue; the run reads it when its turn comes (startEntry). */
  function setPrompts({ entry, prompts }) {
    if (!PROMPT_MODES.includes(prompts)) return { ok: false, status: 400, error: `prompts must be one of ${PROMPT_MODES.join(', ')}` };
    const e = rec.entries.find(x => x.id === String(entry || ''));
    if (!e) return { ok: false, status: 404, error: 'That post is not in the queue any more.' };
    if (e.source !== undefined && e.source !== 'thread') return { ok: false, status: 409, error: 'That is not a reply.' };
    if (!CANCELLABLE.includes(e.state)) return { ok: false, status: 409, error: e.state === 'running' ? 'This post is already being published.' : 'This post is no longer waiting.' };
    e.args = { ...e.args, prompts };
    persist(); announce();
    return { ok: true };
  }
  /** The owner's Cancel on an entry not yet running: nothing was written, nothing is. */
  function cancel({ entry }) {
    const e = rec.entries.find(x => x.id === String(entry || ''));
    if (!e) return { ok: false, status: 404, error: 'That post is not in the queue any more.' };
    if (!CANCELLABLE.includes(e.state)) return { ok: false, status: 409, error: e.state === 'running' ? 'This post is already being published; it can be stopped from its own steps.' : 'This post is no longer waiting.' };
    moveEntry(e, 'cancelled');
    soon();
    return { ok: true };
  }

  // ---- what the owner's client sees -----------------------------------------------------------------------------------------------
  // the post whose run the queue waits on (the pause names the entry, or, after a restart, only its run)
  const pausedBy = e => !!(rec.state === 'paused_for_run' && rec.paused && (rec.paused.entry === e.id || (rec.paused.run && rec.paused.run === e.run_id)));
  function viewOf(e) {
    const at = order().indexOf(e);
    const ahead = at < 0 ? 0 : at + (runnerBusy() ? 1 : 0);
    return { id: e.id, state: e.state, presence: e.presence || 'away', page_url: e.page_url, page_title: e.page_title || '', thread_id: e.thread_id, label: e.label || '', kind: e.kind || 'new', source: ENTRY_SOURCES.includes(e.source) ? e.source : 'thread',
      pressed_at: e.pressed_at || '', at: e.at, ahead, run: e.run_id || '', started_by: e.started_by || '', why: e.why || '', replaced: e.replaced || 0,
      result: e.result || null, failure: e.failure || null, paused_by: pausedBy(e), pressed_by: PRESSED_BY.includes(e.pressed_by) ? e.pressed_by : 'owner',
      verify_tries: e.verify_tries || 0, retry_at: e.state === 'reverifying' ? (e.retry_at || '') : '',
      replaced_by: e.replaced_by || '', cancelled_for: ENTRY_CANCEL_REASONS.includes(e.cancelled_for) ? e.cancelled_for : '',
      ...(e.args && e.args.scope === 'chosen' ? { thread_ids: e.args.thread_ids.slice() } : {}) };
  }
  function view() {
    return { state: rec.state, max, paused: rec.paused ? { say: rec.paused.say, at: rec.paused.at } : null, entries: rec.entries.map(viewOf),
      ...(unreadable ? { unreadable: { say: unreadable.say, file: unreadable.file, at: unreadable.at } } : {}) };
  }

  // ---- a companion restart: the run record was read first (an unfinished run is interrupted); bring each entry in line ------------
  try {
    // (waiting to run its push again: still so while its run is the failed publish it waited on; else it follows its run, or has none)
    for (const e of rec.entries.filter(x => x.state === 'reverifying')) {
      const run = pub.book.run;
      if (run && run.id === e.run_id && run.mode === 'failed_publish') continue;
      if (run && run.id === e.run_id) reconcile(e);
      if (e.state === 'reverifying') moveEntry(e, 'failed');
    }
    for (const e of rec.entries.filter(x => x.state === 'running' || x.state === 'giving_up')) {
      const run = pub.book.run;
      if (run && run.id === e.run_id) {
        reconcile(e);
        // (stopped in the middle of giving a run up: finish it)
        if (e.state === 'giving_up' && RUN_LIVE.includes(pub.book.mode)) giveUp(e, run);
      } else if (e.state === 'running') moveEntry(e, 'queued');   // its run never got past the pre-flight: nothing was written
      else moveEntry(e, 'failed');
    }
    if (rec.state === 'paused_for_run' && !(rec.paused && pub.book.run.id === rec.paused.run && RUN_LIVE.includes(pub.book.mode))) moveQueue('running');
    if (rec.state === 'running' && RUN_LIVE.includes(pub.book.mode) && !rec.entries.some(x => x.run_id === pub.book.run.id && ['running', 'reverifying', 'giving_up'].includes(x.state))) {
      // a failed run nobody in the queue is giving up: the queue waits for the owner on it, and says so
      if (FAILED_MODES.includes(pub.book.mode) || INTERRUPTED_MODES.includes(pub.book.mode) || pub.book.mode === 'abandon_failed') pauseFor('paused_for_run', { run: pub.book.run.id, say: '' });
    }
  } catch (err) {
    say(`bringing the queue in line after a restart broke: ${String((err && err.stack) || err).slice(0, 600)}`);
    try { pauseFor('paused_for_error', { say: QUEUE_BROKE_SAY }); } catch { /* already */ }
  }
  persist();
  fillWatch();
  verifyWatch();
  soon();

  siteWatch();   // a queue that was waiting for the site when the companion stopped looks again
  return { press, pressNote, pressLibrary, setPrompts, cancel, resume, runAction, view, onMove, pump, moveEntry, moveQueue, get record() { return rec; }, stop() { if (fillTimer) clearInterval(fillTimer); fillTimer = null; if (verifyTimer) clearInterval(verifyTimer); verifyTimer = null; if (siteTimer) clearInterval(siteTimer); siteTimer = null; } };
}
