// library-notes.mjs — ONE RUNNING NOTE PER SAVED BOOK OR PAPER, a DRAFT in the owner's site checkout.
//
// What it is. The owner reads a book or a paper through the Hub and comments on passages; with the option on ("Add to my notes on this book"),
// each comment ALSO becomes an entry at the end of one note about that document, in the order the comments are made: the passage as a block
// quote, the citation under it, then the owner's words. The note is the owner's own writing: the agents' replies in the thread are NOT
// appended (an agent passage the owner asked for with /tk in their own comment is, as the note writer writes it everywhere else).
//
// WHERE A COMMENT GOES, one named list (WHERE) and one field per document (`where`): `comment` (only on the passage), `notes` (also a draft
// entry of the note), `publish` (also an entry, and the note is published: the first time a new blyg post, afterwards a new VERSION of it).
// A comment that summons an agent is always `comment`. Publishing rides the publish queue as an entry of its own source (`library`,
// blyg-queue.mjs pressLibrary; blyg-run.mjs startLibrary): the same runner, the same site commands, the same status words as a reply.
//
// THE NOTE'S PHASE, one field (`phase`, PHASES), moved only by movePhase: `draft` (no `released:`, never public) → `published` (live; it
// never goes back). The first publish makes a NEW file (a fresh id, `released:` set, no `library_key`, no `blyg_stub_of`: it quotes no
// blyg and answers nothing) from the draft, so the draft is never changed by a publish that fails or is cancelled; when the post is live
// the draft file is taken away (a local commit) and the sidecar names the published file. Later appends go to the published file, as drafts
// until the next publish. `library_key` is written into a DRAFT only; the sidecar is the mapping, and the published file never carries it.
//
// What it is NOT (as a draft). It never reaches a feed: the note has NO `released:` line (a draft: the site's private
// drafts preview shows it, no feed does), no `blyg_stub_of` (these are notes, not a reply to anything), no address of the private
// library, no `blyg_sources`. blyg-publish publishes named notes only, so a draft on wip is never swept onto main by it, and
// scripts/blyg-responses-auto commits and ships only _blyg/responses.json (it steps aside, though, while a tracked file has uncommitted
// changes: which is why an appended note is COMMITTED, below, not left modified).
//
// REUSE. The text of an entry is made with blyg-note.mjs (ownText: the owner's words, a /tk passage as the site's generated box;
// quoteBlock; blygKeyLines: `blyg_generated`, `blyg_figures`, `blyg_prompts`; renderFront: the owner's own front-matter template).
// "Where my blyg lives" (blyg-home.mjs validateHome) says which checkout; with none set, the option is simply absent.
//
// WHERE THINGS ARE. The note: the notes folder of that setting, named by its file-name pattern from the title's slug, fixed at creation and
// never renamed. Its IDENTITY is the record key, in its front matter (`library_key`) and in this module's file `library-notes.json` (0600,
// beside the records): { <key>: { file, id, title, add, entries: [{ thread, generated, silent }], pending: [thread ids] } }. A title change
// rewrites the note's `title:` line and nothing else; the same file goes on being appended to.
//
// STAGING. A draft written to the work tree and left would stop scripts/blyg-responses-auto ("uncommitted changes in tracked files") and
// blyg-publish's own tree check, so each write is committed at once, LOCALLY, ON `wip` ONLY, as a commit of that ONE file
// (`git commit --only -- <file>`; never pushed; hooks off). Refused, with a plain reason and the entry kept in `pending` for the next try,
// when: the checkout is not on wip, a publish holds the site or is unfinished, the note has uncommitted work of the owner's, or git refuses.
// This is the narrow draft-writing path the one-click machinery lacks (its --stage-note/--prepare-note stage a NEW note to be PUBLISHED,
// and leave an edit of an existing note as an uncommitted change).
//
// IDEMPOTENT AND SERIALISED. Each entry is keyed by its thread's id: a retry finds it and adds nothing. One queue per note (per record key).
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { writeJson, readJson } from './fsjson.mjs';
import { chapterOf } from './chapter-label.mjs';
import { sha, promptsChangelog, withPrompts } from './hub-posts.mjs';
import { validateHome, filenameFor, draftsUrlFor, minimalEnv } from './blyg-home.mjs';
import { ownNameOf } from './note-quotes.mjs';
import { DEFAULT_TEMPLATE, DEFAULT_PROMPTS, PROMPT_MODES, promptsFactsOf, ESCAPES, DEFAULT_ESCAPE, blygKeyLines, renderFront, ownText, quoteBlock, isPublishableMsg, slugOf, uniqueSlug, newBlygId, dayOf, yamlString, clean } from './blyg-note.mjs';

/** Where a comment goes, one named list; the choice is ONE field per document (`where`), changed only by setWhere. '' (never chosen): `notes` once
 *  the note exists, else `comment`. MIGRATION, once, when the sidecar is read: the old `add` field (on | off | unasked) becomes `where`:
 *  on → notes, off → comment, unasked → not chosen; `add` is then deleted. */
export const WHERE = Object.freeze(['comment', 'notes', 'publish']);
/** The note's phase: one field, moved only by movePhase. */
export const PHASES = Object.freeze(['draft', 'published']);
export const PHASE_MOVES = Object.freeze({ draft: Object.freeze(['published']), published: Object.freeze([]) });
export class IllegalPhaseMove extends Error {}
export function movePhase(rec, to) {
  if (!PHASES.includes(to) || !(PHASE_MOVES[rec.phase] || []).includes(to)) throw new IllegalPhaseMove(`library notes: cannot go from ${rec.phase} to ${to}`);
  rec.phase = to;
  return rec;
}
const LEGACY_ADD = Object.freeze({ on: 'notes', off: 'comment' });
/** The words the Hub shows for why a publish was not made (the codes are the reply path's where it has one: hub-link CANNOT_ADD). */
export const RELEASE_SAY = Object.freeze({
  'cannot-add-outside': 'Your notes were edited by hand since they were last published, so this was not published from here. It is saved in your notes as a draft.',
  'cannot-add-changed': 'Your notes changed on your computer before this could go out, so it was not published. It is saved in your notes as a draft.',
  'release-open': 'Your notes are being published just now. This is saved in your notes as a draft and goes out with the next publish.',
  'not-added': 'That comment is not added to your notes (it is addressed to an agent, or not typed by you).',
  'not-staged': 'Your site could not take the draft right now, so nothing was published. Your comment is saved on the passage and waits to be added to your notes.',
  waiting: 'An agent passage in this comment is not written yet. It waits, and is added to your notes when it is.',
  'queue-refused': 'Your computer did not queue the publish. Your comment is saved in your notes as a draft.',
  'no-site': 'No site is set up for your notes.'
});
/** What the thread says when the passage a rerun wrote could not be put in the note's entry (kept per thread in the sidecar: `says`). */
export const NOTE_SAY = Object.freeze({
  hand: 'Your notes were edited by hand, so the passage there was not changed.',
  lost: 'The earlier passage could not be found in your notes, so the passage there was not changed.',
  published: 'The published notes still show the earlier passage; it changes when you next publish.'
});
export const NOTE_LIMITS = Object.freeze({ titleChars: 120, entries: 1000, noteChars: 400_000, pending: 50 });
const KEY_RE = /^[0-9a-f]{40}$/;
const THREAD_RE = /^[A-Za-z0-9_-]{1,80}$/;
const oneLine = v => clean(v).replace(/\s+/g, ' ').trim();
/** Words made safe to sit inside the citation line: nothing markdown, HTML, Liquid or a directive could read. */
const plain = v => oneLine(v).replace(/[\\[\]*_`<>{}|!#$&~]/g, ' ').replace(/\s+/g, ' ').trim();
export const defaultTitle = docTitle => `Notes on ${plain(docTitle) || 'this document'}`.slice(0, NOTE_LIMITS.titleChars);

/** The real paper's address, ONLY when the record itself carries an identifier in a field made for one (never guessed from anything else).
 *  → { label, url } | null. A DOI (10.xxxx/…) or an arXiv id (yymm.nnnnn, or archive/yymmnnn); in the record's `file_name` (a bare id such as
 *  2301.01234v2.pdf, or an https://doi.org/… or arxiv.org address saved as the name). */
export function identifierOf(page) {
  // (the record keeps no field for one: article_meta holds title, author, published only, and `source` is where an agent's artifact was made
  // from. What the record of a paper does keep is the file's name, so an identifier is taken from that and from nowhere else.)
  const fields = [page && page.file_name].map(v => String(v == null ? '' : v).trim()).filter(Boolean);
  for (const f of fields) {
    const d = /^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)?(10\.\d{4,9}\/[-._;()/:A-Za-z0-9]+)$/i.exec(f.replace(/\.pdf$/i, ''));
    if (d) return { label: `doi:${d[1]}`, url: `https://doi.org/${d[1]}` };
    const a = /^(?:arxiv:\s*|https?:\/\/arxiv\.org\/(?:abs|pdf)\/)?(\d{2}(?:0[1-9]|1[0-2])\.\d{4,5})(?:v\d+)?$/i.exec(f.replace(/\.pdf$/i, ''));
    if (a && Number(a[1].slice(0, 2)) >= 7) return { label: `arXiv:${a[1]}`, url: `https://arxiv.org/abs/${a[1]}` };
  }
  return null;
}

export { chapterOf };

/** The citation line under a quoted passage. A book: author, *title*, chapter number and title. A paper: author, *title*, the page, and the
 *  identifier's link when there is one. Plain words only; `—` first. */
export function citationOf(page, thread, kind = page && page.kind) {
  const meta = (page && page.article_meta) || {};
  const title = plain(meta.title || (page && page.title) || '');
  const author = plain(meta.author || '');
  const parts = [];
  if (author) parts.push(author);
  if (title) parts.push(`*${title}*`);
  if (kind === 'book') {
    // the chapter's OWN number, only when its title starts with one; `chapter_no` is the file's place in the EPUB (front matter counts), never a chapter
    const { n, title: chapter } = chapterOf((thread && thread.section) || '');
    const where = [n ? `ch. ${n}` : '', chapter].filter(Boolean).join(', ');
    if (where) parts.push(where);
    // what the owner said of the place, when a note was left by `library-note add` (library-note.mjs): the chapter as typed and the page printed on the paper
    const given = plain((thread && thread.chapter_given) || '');
    if (given && !where) parts.push(/^\d+$/.test(given) ? `ch. ${given}` : given);
    const printed = Number(thread && thread.printed_page);
    if (Number.isInteger(printed) && printed > 0) parts.push(`p. ${printed}`);
    return parts.length ? `— ${parts.join(', ')}` : '';
  }
  const pg = Number(thread && (thread.page || thread.page_number));
  if (pg > 0) parts.push(`p. ${pg}`);
  const id = identifierOf(page);
  const line = parts.join(', ');
  const link = id ? `[${id.label}](${id.url})` : '';
  return line || link ? `— ${[line, link].filter(Boolean).join(' · ')}` : '';
}

/** The citation of a book's passage as the first version of this module wrote it (until aa46c25): `ch. <the chapter file's place in the EPUB>, <title>`. Used ONLY
 *  to recognise an entry written then (backfillBlocks); nothing is written with it. A paper's citation never changed. */
export function legacyCitationOf(page, thread, kind = page && page.kind) {
  if (kind !== 'book') return citationOf(page, thread, kind);
  const meta = (page && page.article_meta) || {};
  const title = plain(meta.title || (page && page.title) || '');
  const author = plain(meta.author || '');
  const parts = [];
  if (author) parts.push(author);
  if (title) parts.push(`*${title}*`);
  const n = Number(thread && thread.chapter_no) > 0 ? `ch. ${Number(thread.chapter_no)}` : '';
  const where = [n, plain((thread && thread.section) || '')].filter(Boolean).join(', ');
  if (where) parts.push(where);
  return parts.length ? `— ${parts.join(', ')}` : '';
}

/** One comment as the entry the note gets. → { ok: true, block, generated, silent } | { ok: false, why, wait? } (`wait`: an agent passage not written yet: ask again later)
 *  `form` 'old' and `escape` are for recognising entries written earlier (backfillBlocks): the first citation form, and one of ESCAPES in place of the site's own. */
export function entryOf({ page, thread, home, kind, form = 'now', escape: only }) {
  const first = (thread.msgs || []).find(m => m && m.kind !== 'tools');
  if (!isPublishableMsg(first)) return { ok: false, why: 'a comment addressed to an agent, or not typed by you, is not added to your notes' };
  const escape = ESCAPES.includes(only) ? only : ESCAPES.includes(home && home.escape) ? home.escape : DEFAULT_ESCAPE;
  const r = ownText(first, { escape, titleFrom: 'words' });
  if (r.blocked.length) return { ok: false, why: r.blocked[0], wait: r.blocked.some(b => /not written yet/.test(b)) };
  const words = r.parts ? r.parts.filter(Boolean).join('\n\n') : r.text;
  if (!words) return { ok: false, why: 'that comment has no words' };
  const quote = clean(thread.quote).trim();
  const cite = quote ? (form === 'old' ? legacyCitationOf(page, thread, kind) : citationOf(page, thread, kind)) : '';
  const quoted = quote ? [quoteBlock(quote, { escape }), cite ? `>\n> ${cite}` : ''].filter(Boolean).join('\n') : '';
  return { ok: true, block: [quoted, words].filter(Boolean).join('\n\n'), generated: r.generated, silent: [...new Set(r.bareLinks || [])] };
}

// ---- the note's text ------------------------------------------------------------------------
const FM = /^---\n([\s\S]*?)\n---\n?/;
const KEY_BLOCKS = /^(blyg_generated|blyg_prompts|blyg_figures|blyg_silent_links):/;
export function splitNote(text) {
  const m = FM.exec(String(text));
  return m ? { front: m[1].split('\n'), body: String(text).slice(m[0].length).replace(/\n+$/, '') } : null;
}
/** The front matter lines without the generated-passage blocks (written again from the entries each time). */
function withoutKeyBlocks(front) {
  const out = [];
  let skipping = false;
  for (const l of front) {
    if (KEY_BLOCKS.test(l)) { skipping = true; continue; }
    if (skipping && (/^\s/.test(l) || /^-\s/.test(l))) continue;
    skipping = false;
    out.push(l);
  }
  return out;
}

// ---- ENTRIES WRITTEN BEFORE `block` WAS KEPT ---------------------------------------------------------------------------------------------------------------------
// An entry added before the module kept its exact text (`block`) cannot be found again in the note, so a rewritten passage could not be put in place. The text is
// recovered ONCE (backfillBlocks, below) and only when the note is provably the module's own writing, by one of two proofs; both end in a cut of the body that is
// checked to give the body back exactly. These two functions are the checks; they read nothing but their arguments.
const JOIN = '\n\n';
/** PROOF A, the body is exactly what the module itself would write for these entries. `candidates[k]`: the texts entry k may have been written as (one for an entry that
 *  already has its block). The body is compared after normalising trailing whitespace only. → the matched text of each entry, in order | null */
export function matchRendered(body, candidates) {
  const text = String(body).replace(/\s+$/, '');
  let pos = 0;
  const out = [];
  for (let k = 0; k < candidates.length; k++) {
    const last = k === candidates.length - 1;
    const hit = candidates[k].find(c => { const t = last ? String(c).replace(/\s+$/, '') : String(c); return t && text.startsWith(t, pos) && (last ? pos + t.length === text.length : text.startsWith(JOIN, pos + t.length)); });
    if (hit === undefined) return null;
    const t = last ? String(hit).replace(/\s+$/, '') : String(hit);
    out.push(t);
    pos += t.length + (last ? 0 : JOIN.length);
  }
  return pos === text.length && out.join(JOIN) === text ? out : null;
}
/** PROOF B's cut: the body of a note that is the module's own writing, cut into its entries. Entries are joined by a blank line and each begins with its quote block when
 *  it has one, so entry k ends where entry k+1 begins: at the ONE place after k's own beginning where a blank line is followed by k+1's beginning (its stored block, or
 *  its quote block). `entries[k]`: { block?: string, quotes: [the quote blocks the entry may begin with; none when its comment quotes nothing] }. An entry whose
 *  beginning cannot be told, a boundary found twice or not at all, or a cut that does not join back to the body exactly: null (nothing is backfilled). → the text of each entry | null */
export function cutByEntries(body, entries) {
  const text = String(body).replace(/\s+$/, '');
  const begins = (e, at) => (e.block ? text.startsWith(e.block, at) : e.quotes.some(q => text.startsWith(q, at)));
  let pos = 0;
  const out = [];
  for (let k = 0; k < entries.length; k++) {
    const e = entries[k];
    if (!begins(e, pos) && !(e.quotes.length === 0 && !e.block)) return null;
    if (e.block) { if (!text.startsWith(e.block, pos)) return null; }
    let end;
    if (k === entries.length - 1) end = text.length;
    else {
      const n = entries[k + 1];
      const marks = n.block ? [n.block] : n.quotes;
      if (!marks.length) return null;
      const own = e.block ? e.block.length : Math.max(0, ...e.quotes.filter(q => text.startsWith(q, pos)).map(q => q.length));
      const at = new Set();
      for (const m of marks) for (let i = text.indexOf(JOIN + m, pos + own); i >= 0; i = text.indexOf(JOIN + m, i + 1)) at.add(i);
      if (at.size !== 1) return null;
      end = [...at][0];
    }
    const block = text.slice(pos, end);
    if (!block || (e.block && block !== e.block)) return null;
    out.push(block);
    pos = end + (k === entries.length - 1 ? 0 : JOIN.length);
  }
  return pos === text.length && out.join(JOIN) === text ? out : null;
}
const titleLine = t => `title: ${yamlString(t)}`;
function setLine(front, re, line) {
  const at = front.findIndex(l => re.test(l));
  if (at >= 0) front[at] = line; else front.push(line);
  return front;
}
function keyLinesOf(entries, prompts = DEFAULT_PROMPTS) {
  const generated = entries.flatMap(e => e.generated || []);
  const silent = [...new Set(entries.flatMap(e => e.silent || []))];
  return blygKeyLines({ generated, silentLinks: silent, prompts: PROMPT_MODES.includes(prompts) ? prompts : DEFAULT_PROMPTS });
}

/** createLibraryNotes({ store, home, now, git, siteBusy, press, entry }) → { status, setWhere, setAdd, setTitle, append, release, plan, published, flush, flushAll, find }.
 *  `press({ key, label })` → { ok, queued: { id } } | { ok: false, error }: puts the note's publish in the publish queue (blyg-queue pressLibrary).
 *  `entry(id)` → the queue's view of an entry ({ state, paused_by, result }) or null: how a publish's outcome is known (never a stored mode). */
export function createLibraryNotes({ store, home = () => { const v = validateHome(store.readConfig().blyg_home); return v.ok ? v.settings : null; }, now = () => new Date(),
  dir = store.DIR, git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', env: minimalEnv([]), stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }),
  siteBusy = top => { try { return fs.existsSync(path.join(top, '.git', 'blyg-publish.lock')); } catch { return false; } },
  press = () => ({ ok: false, error: 'Publishing is not set up on your computer.' }), entry = () => null } = {}) {
  const file = path.join(dir, 'library-notes.json');
  // (the old `add` field is migrated to `where` the first time the file is read, and written back once)
  const read = () => {
    const all = readJson(file, {}) || {};
    let changed = false;
    for (const v of Object.values(all)) {
      if (v && typeof v === 'object' && 'add' in v) {
        if (!v.where && LEGACY_ADD[v.add]) v.where = LEGACY_ADD[v.add];
        delete v.add; changed = true;
      }
    }
    if (changed) writeJson(file, all, { mode: 0o600 });
    return all;
  };
  const write = all => writeJson(file, all, { mode: 0o600 });
  const pageOf = key => (KEY_RE.test(String(key)) ? store.readPageByKey(key) : null);
  // ONE QUEUE PER NOTE: a second append for the same record waits for the first
  const queues = new Map();
  function serial(key, fn) {
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    queues.set(key, next);
    next.finally(() => { if (queues.get(key) === next) queues.delete(key); }).catch(() => {});
    return next;
  }
  const docTitle = page => oneLine(ownNameOf(page));
  const rec = (all, key, page) => ({ refused: [], where: '', phase: 'draft', ours: '', release: null, published: null, stale: [],
    ...(all[key] || { file: '', id: '', slug: '', title: defaultTitle(docTitle(page)), entries: [], pending: [] }) });
  const rel = (S, name) => path.relative(S.top, path.join(S.folder, name));
  const exists = (S, r) => !!r.file && fs.existsSync(path.join(S.top, r.file));
  const textOf = (S, r) => { try { return fs.readFileSync(path.join(S.top, r.file), 'utf8'); } catch { return null; } };


  // ---- BACKFILL of `block` (see ENTRIES WRITTEN BEFORE `block` WAS KEPT) ----
  // WHEN: a document with a note file and at least one entry without its block. WHAT: each such entry's `block` is stored, nothing else is changed (the note file is not
  // touched). ONLY IF the note is provably the module's own writing, by either:
  //   A  the note's body is exactly what the module itself would write for its entries, each rendered from the record (the citation in its current form or the first one,
  //      `ch. <file position>, <title>`; the site's escaping or the other; the brace-escaped maths as written) joined by a blank line, trailing whitespace the only thing
  //      not compared; the entries are then those renderings;
  //   B  every commit that touched the note file in the site checkout has a subject starting "Notes on a saved document:" and the working file is HEAD's (so a hand edit,
  //      committed or not, or any other tool's commit, rules it out); the body is then cut at the entry boundaries (cutByEntries), which must give the body back exactly.
  // Otherwise nothing is stored and the note is left as it is: a rewrite then says why (refreshNow). IDEMPOTENT: an entry with a block is never touched, and a document that
  // fails is not examined again until its note changes (`unhealed`, in memory). → true when blocks were stored.
  const unhealed = new Map();
  const machineHistory = (S, r) => {
    try {
      git(['ls-files', '--error-unmatch', '--', r.file], S.top);
      const subjects = git(['log', '--format=%s', '--', r.file], S.top).split('\n').filter(Boolean);
      return subjects.length > 0 && subjects.every(x => x.startsWith('Notes on a saved document:')) && git(['status', '--porcelain', '--', r.file], S.top).trim() === '';
    } catch { return false; }
  };
  function backfillBlocks(key) {
    const page = pageOf(key);
    const S = home();
    if (!page || !S) return false;
    const all = read();
    const r = all[key];
    if (!r || !r.file || !(r.entries || []).some(e => !e.block)) return false;
    const cur = textOf(S, r);
    const parts = cur === null ? null : splitNote(cur);
    if (!parts) return false;
    const fingerprint = `${sha(cur)}:${r.entries.length}`;
    if (unhealed.get(key) === fingerprint) return false;
    const kind = store.kindOf(page);
    const threadOf = e => (page.threads || []).find(x => x.id === e.thread);
    const escapes = [...new Set([ESCAPES.includes(S.escape) ? S.escape : DEFAULT_ESCAPE, ...ESCAPES])];
    const rendered = e => {
      const thread = threadOf(e);
      const out = new Set();
      if (thread) for (const form of ['now', 'old']) for (const escape of escapes) { const x = entryOf({ page, thread, home: S, kind, form, escape }); if (x.ok) out.add(x.block); }
      return [...out];
    };
    let blocks = matchRendered(parts.body, r.entries.map(e => (e.block ? [e.block] : rendered(e))));
    if (!blocks && machineHistory(S, r)) {
      blocks = cutByEntries(parts.body, r.entries.map(e => {
        const thread = threadOf(e);
        const quote = thread ? clean(thread.quote).trim() : '';
        return { block: e.block || '', quotes: quote ? escapes.map(escape => quoteBlock(quote, { escape })) : [] };
      }));
    }
    if (!blocks) { unhealed.set(key, fingerprint); return false; }
    all[key] = { ...r, entries: r.entries.map((e, k) => (e.block ? e : { ...e, block: blocks[k] })) };
    write(all);
    unhealed.delete(key);
    return true;
  }

  // ---- a publish's outcome, derived from its queue entry (never a mode of its own) ----
  /** Is the publish this record started still going (queued, running, or failed where the site may have published and the queue waits for the owner)? */
  const OPEN = Object.freeze(['queued', 'filling', 'needs_look', 'running', 'reverifying', 'giving_up']);
  const entryOpen = e => !!e && (OPEN.includes(e.state) || (e.state === 'failed' && e.paused_by === true));
  const releaseOpen = r => !!r.release && entryOpen(entry(r.release.entry));
  /** A publish that ended: published → the note's phase and file move on; failed or cancelled → the record is as it was (the draft was never changed). */
  function settle(key, facts = null) {
    const all = read();
    const r = all[key];
    if (!r || !r.release) return false;
    const e = facts ? null : entry(r.release.entry);
    const done = facts || (e && e.state === 'published' ? e.result || {} : null);
    if (!done) {
      if (entryOpen(e)) return false;
      console.warn(`[library-notes] ${key.slice(0, 8)} the publish ended without going out (${e ? e.state : 'entry gone'}): the draft is as it was`);
      all[key] = { ...r, release: null };
      write(all);
      return true;
    }
    const S = home();
    const rl = r.release;
    const next = { ...r, release: null };
    if (rl.kind === 'new') {
      movePhase(next, 'published');
      next.stale = [...new Set([...(r.stale || []), r.file].filter(Boolean))];
      next.draft_sha = rl.draft_sha || '';
      next.file = rl.file; next.id = rl.id;
    }
    next.published = { address: String(done.address || ''), version: Number(done.version) || (r.published ? r.published.version + 1 : 1), at: now().toISOString(), entries: rl.entries || r.entries.length };
    const text = S ? textOf(S, next) : null;
    next.ours = text === null ? '' : sha(text);
    all[key] = next;
    write(all);
    if (S) cleanStale(key, S);
    return true;
  }
  /** The old draft file, once its post is live: taken away by a local commit on wip, only if it is still exactly what was published from. */
  function cleanStale(key, S) {
    const all = read();
    const r = all[key];
    if (!r || !(r.stale || []).length) return;
    const keep = [];
    for (const f of r.stale) {
      const abs = path.join(S.top, f);
      if (!fs.existsSync(abs)) continue;
      if (f === r.file) continue;
      if (sha(fs.readFileSync(abs, 'utf8')) !== r.draft_sha) { console.warn(`[library-notes] ${key.slice(0, 8)} the old draft ${path.basename(f)} was changed since it was published from: left as it is`); continue; }
      if (guard(S, f)) { keep.push(f); continue; }
      try {
        git(['rm', '-q', '--', f], S.top);
        git(['-c', 'core.hooksPath=/dev/null', 'commit', '--only', '--no-verify', '-q', '-m', `Notes on a saved document: ${r.title} (the draft, now published)`, '--', f], S.top);
      } catch (e) { keep.push(f); console.warn(`[library-notes] ${key.slice(0, 8)} the old draft could not be taken away: ${String((e && e.stderr) || (e && e.message) || e).split('\n')[0].slice(0, 120)}`); }
    }
    all[key] = { ...r, stale: keep };
    write(all);
  }
  /** Has the published note been edited by hand since this module last wrote it (and is it not simply what is live)? */
  function handEdited(S, r) {
    if (r.phase !== 'published' || !r.ours) return false;
    const cur = textOf(S, r);
    if (cur === null || sha(cur) === r.ours) return false;
    // (the owner published their own edit from their computer: the note is then what main has, and it is theirs and live)
    try { if (git(['show', `main:${r.file}`], S.top) === cur) return false; } catch { /* no such file on main */ }
    return true;
  }

  /** What the reader shows. → { available, title, where, phase, exists, file, url, entries, unpublished, published?, release, publish } — `available` false when no site is set up. */
  function status(key) {
    const page = pageOf(key);
    if (!page) return { code: 'unknown' };
    const S = home();
    if (!S) return { available: false };
    settle(key);
    backfillBlocks(key);
    const r = rec(read(), key, page);
    const has = exists(S, r);
    const url = has && S.drafts_url && r.id && r.phase === 'draft' ? draftsUrlFor(S.drafts_url, { permalink: `/b/${r.id}`, slug: path.basename(r.file, '.md'), id: r.id }) : '';
    // a comment waiting (the site was busy, a passage not written yet) is tried again whenever the reader asks, if the site is free now: no timer
    if (r.pending.length && !queues.has(key) && !siteBusy(S.top) && !releaseOpen(r)) flush(key).then(x => { if (x && x.ok === false && x.say) console.warn(`[library-notes] retry: ${x.say}`); }).catch(() => {});
    const e = r.release ? entry(r.release.entry) : null;
    const edited = handEdited(S, r);
    const why = releaseOpen(r) ? 'release-open' : edited ? 'cannot-add-outside' : '';
    return { available: true, kind: store.kindOf(page), title: r.title, where: WHERE.includes(r.where) ? r.where : (has ? 'notes' : 'comment'), phase: r.phase,
      // `add` is not stored: it is `where` as the Discuss extension's tick reads it (docnotes.js), worked out here on every ask
      add: !WHERE.includes(r.where) ? 'unasked' : r.where === 'comment' ? 'off' : 'on', exists: has, file: has ? path.basename(r.file) : '',
      ...(url ? { url } : {}), entries: r.entries.length, unpublished: Math.max(0, r.entries.length - (r.published ? r.published.entries || 0 : 0)), pending: r.pending.length,
      prompts: promptsOf(r, has ? textOf(S, r) : null), refused: r.refused.length, ...(r.refused.length ? { refused_why: r.refused[r.refused.length - 1].why } : {}),
      ...(r.published && r.published.address ? { address: r.published.address } : {}), ...(r.published ? { version: r.published.version } : {}),
      // (the published note's blyg id: what the Hub names it by in its Published view, and for "Show the prompts" / "Hide the prompts")
      ...(r.phase === 'published' && r.id ? { post_id: r.id, agent_text: has && /^blyg_generated:/m.test(textOf(S, r) || '') } : {}),
      ...(e ? { release: e.state === 'failed' && e.paused_by ? 'paused' : e.state } : {}), publish: { can: !why, ...(why ? { why } : {}) } };
  }
  function setWhere(key, to) {
    if (!WHERE.includes(to)) return { code: 'bad-where' };
    const page = pageOf(key);
    if (!page) return { code: 'unknown' };
    const all = read();
    all[key] = { ...rec(all, key, page), where: to };
    write(all);
    return { ok: true };
  }
  /** The old on/off tick (an older Hub): on → notes, off → comment. */
  const setAdd = (key, to) => (LEGACY_ADD[to] ? setWhere(key, LEGACY_ADD[to]) : { code: 'bad-add' });

  // the note's prompts choice: the one the owner made for this document, else the one its file already holds (a note that has one keeps it), else locked
  const promptsOf = (r, text) => (PROMPT_MODES.includes(r.prompts) ? r.prompts : text ? promptsFactsOf(text).prompts : DEFAULT_PROMPTS);

  // ---- writing + staging ----
  function guard(S, relNote) {
    if (siteBusy(S.top)) return 'your site is busy publishing: try again when it is done';
    let branch = '';
    try { branch = git(['rev-parse', '--abbrev-ref', 'HEAD'], S.top).trim(); } catch { return 'your site checkout could not be read'; }
    if (branch !== 'wip') return 'your site checkout is not on its wip branch, so the draft was not written';
    try { if (git(['status', '--porcelain', '--untracked-files=no', '--', relNote], S.top).trim()) return 'your note has changes of your own that are not committed yet: commit them first'; } catch { return 'your site checkout could not be read'; }
    return '';
  }
  function stage(S, relNote, message) {
    git(['add', '--', relNote], S.top);
    git(['-c', 'core.hooksPath=/dev/null', 'commit', '--only', '--no-verify', '-q', '-m', message, '--', relNote], S.top);
  }
  /** Write `text` as the note and commit just it; on failure the file is put back as it was. → '' | a reason */
  function put(S, r, text, message) {
    const abs = path.join(S.top, r.file);
    const before = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : null;
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const tmp = `${abs}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, abs);
    try { stage(S, r.file, message); return ''; } catch (e) {
      if (before === null) { try { fs.rmSync(abs); } catch { /* gone */ } } else fs.writeFileSync(abs, before);
      try { git(['reset', '-q', '--', r.file], S.top); } catch { /* nothing staged */ }
      return `git did not take the draft (${String((e && e.stderr) || (e && e.message) || e).split('\n')[0].slice(0, 120)})`;
    }
  }
  function newNoteText(S, r, page, key, entries, blocks, prompts = r.prompts) {
    const day = dayOf(now(), S.timezone);
    const front = renderFront(S.template || DEFAULT_TEMPLATE, { title: r.title, created: day, released: day, slug: path.basename(r.file, '.md'), id: r.id, keyLines: keyLinesOf(entries, prompts) })
      .filter(l => !/^released:/.test(l));
    setLine(front, /^title:/, titleLine(r.title));
    front.push(`library_key: "${key}"`);
    return `---\n${front.join('\n')}\n---\n${blocks.join('\n\n')}\n`;
  }

  const freshSlug = (S, r, day, also = () => false) => {
    const taken = new Set((fs.existsSync(S.folder) ? fs.readdirSync(S.folder) : []).map(n => n.replace(/\.md$/, '')));
    const base = slugOf(r.title, { date: day });
    let slug = uniqueSlug(base, taken);
    // (never a name some essay's figure folder already holds: `also`)
    while (also(slug)) { taken.add(slug); slug = uniqueSlug(base, taken); }
    return slug;
  };
  /** THE NAME OF THIS DOCUMENT'S RUNNING NOTE, the one name its figures sit under (`_code/<name>/`, `assets/plots/<name>/`, `assets/imgs/<name>/`) so the files lie
   *  beside the note that shows them. The note's own slug once it exists; before, the slug it WILL have, kept on the record now so the note, made later, takes it.
   *  `also(name)` says a name that something else holds (a figure folder of another essay); such a name is never chosen. → the name | '' (no such document, or no site) */
  function slugFor(key, { also = () => false } = {}) {
    const page = pageOf(key);
    if (!page) return '';
    const S = home();
    if (!S) return '';
    const all = read();
    const r = rec(all, key, page);
    if (r.slug) return r.slug;
    if (r.file) return path.basename(r.file, '.md');
    const slug = freshSlug(S, r, dayOf(now(), S.timezone), also);
    all[key] = { ...r, slug };
    write(all);
    return slug;
  }

  /** Add the comment in thread `threadId` to the document's note. → { ok, added, file? } | { ok: false, code, say } — idempotent per thread.
   *  While a publish of the note is going out, nothing is written (the run is reading the note): the comment waits, as a draft entry to come. */
  function appendNow(key, threadId) {
    return (async () => {
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown', say: 'That book or paper is no longer in your library.' };
      if (!THREAD_RE.test(String(threadId))) return { ok: false, code: 'bad-thread', say: 'no such comment' };
      const S = home();
      if (!S) return { ok: false, code: 'no-site', say: 'No site is set up for your notes.' };
      settle(key);
      backfillBlocks(key);
      const all = read();
      const r = rec(all, key, page);
      const queue = [...new Set([...r.pending, String(threadId)])].filter(t => !r.entries.some(e => e.thread === t));
      if (!queue.length) return { ok: true, added: 0, file: r.file ? path.basename(r.file) : '' };
      if (releaseOpen(r)) {
        r.pending = [...new Set([...r.pending, String(threadId)])].slice(-NOTE_LIMITS.pending);
        all[key] = r; write(all);
        return { ok: false, code: 'release-open', say: RELEASE_SAY['release-open'] };
      }
      // every comment waiting, in the order made (the thread's own order on the record), each once
      const order = (page.threads || []).map(t => t.id);
      queue.sort((a, b) => order.indexOf(a) - order.indexOf(b));
      const made = [];
      let wait = false, why = '';
      for (const t of queue) {
        const thread = (page.threads || []).find(x => x.id === t);
        if (!thread) continue;
        const e = entryOf({ page, thread, home: S, kind: store.kindOf(page) });
        // a refusal is never silent: logged, and kept in `refused` (the reader says so in words). Only a comment that is not the owner's own words is refused for good; the rest wait.
        if (!e.ok) {
          why = e.why; wait = wait || !!e.wait;
          console.warn(`[library-notes] ${key.slice(0, 8)} thread ${t}: ${e.wait ? 'waiting' : 'not added'}: ${e.why}`);
          if (!e.wait) { r.pending = r.pending.filter(x => x !== t); r.refused = [...r.refused.filter(x => x.thread !== t), { thread: t, why: String(e.why).slice(0, 160) }].slice(-20); }
          continue;
        }
        if (r.entries.length + made.length >= NOTE_LIMITS.entries) { why = 'the note has as many entries as it holds'; break; }
        made.push({ thread: t, block: e.block, generated: e.generated, silent: e.silent });
      }
      if (!made.length) { all[key] = { ...r, pending: wait ? r.pending : r.pending.filter(t => t !== String(threadId)) }; if (wait && !all[key].pending.includes(String(threadId))) all[key].pending.push(String(threadId)); write(all); return { ok: false, code: wait ? 'waiting' : 'not-added', say: why }; }
      // the file: made once, its name fixed
      let abs;
      const hadFile = exists(S, r);
      if (!r.file) {
        const day = dayOf(now(), S.timezone);
        // (the slug a /tk figure may already have been made under, slugFor: the note takes the name its figures sit under)
        const slug = r.slug || freshSlug(S, r, day);
        r.file = rel(S, filenameFor(S.filename, { slug, date: day }));
        r.id = r.id || newBlygId();
        r.slug = slug;
      }
      abs = path.join(S.top, r.file);
      const problem = guard(S, r.file);
      if (problem) { r.pending = [...new Set([...r.pending, ...made.map(m => m.thread)])].slice(-NOTE_LIMITS.pending); if (!hadFile) { r.file = ''; r.id = ''; } all[key] = r; write(all); return { ok: false, code: 'not-staged', say: problem }; }
      const entries = [...r.entries, ...made.map(m => ({ thread: m.thread, generated: m.generated, silent: m.silent, block: m.block }))];
      const edited = handEdited(S, r);
      let text;
      if (!hadFile) text = newNoteText(S, r, page, key, entries, made.map(m => m.block));
      else {
        const cur = splitNote(fs.readFileSync(abs, 'utf8'));
        if (!cur) return { ok: false, code: 'not-a-note', say: 'your note no longer has front matter: it was not changed' };
        const front = withoutKeyBlocks(cur.front);
        front.push(...keyLinesOf(entries, promptsOf(r, fs.readFileSync(abs, 'utf8'))));
        text = `---\n${front.join('\n')}\n---\n${[cur.body, ...made.map(m => m.block)].filter(Boolean).join('\n\n')}\n`;
      }
      if (text.length > NOTE_LIMITS.noteChars) return { ok: false, code: 'too-long', say: 'the note would be longer than it may be' };
      const bad = put(S, r, text, `Notes on a saved document: ${r.title} (${r.phase === 'published' ? 'draft addition to a published post' : 'draft, not published'})`);
      if (bad) { r.pending = [...new Set([...r.pending, ...made.map(m => m.thread)])].slice(-NOTE_LIMITS.pending); if (!hadFile) { r.file = ''; r.id = ''; } all[key] = r; write(all); return { ok: false, code: 'not-staged', say: bad }; }
      r.entries = entries;
      r.pending = r.pending.filter(t => !made.some(m => m.thread === t));
      // (a note edited by hand stays "edited by hand": its own words are not made the baseline by an append)
      if (!edited) r.ours = sha(text);
      all[key] = r;
      write(all);
      return { ok: true, added: made.length, file: path.basename(r.file) };
    })();
  }
  const append = (key, threadId) => serial(key, () => appendNow(key, threadId));

  /** A comment's agent passage was written AGAIN (a rerun, or its instruction reworded and run): the comment's entry in the note is made again from the thread
   *  as it now stands, IN PLACE (the same entry, the same place; never a second one), and `blyg_generated` / `blyg_figures` are written again from the entries.
   *  The old block is found by its exact words (kept on the entry when it was added; an entry from before that is given its block first, backfillBlocks, when the
   *  note is provably the module's own); where it cannot be found exactly the note is left alone and the thread says why: edited by hand, or not found. A published note is changed on the draft side only (its file here, until the next publish) and the thread says the
   *  published one still shows the earlier passage. A comment that is not an entry of the note: nothing to do. */
  function refreshNow(key, threadId) {
    return (async () => {
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown', say: 'That book or paper is no longer in your library.' };
      if (!THREAD_RE.test(String(threadId))) return { ok: false, code: 'bad-thread', say: 'no such comment' };
      const S = home();
      if (!S) return { ok: true, changed: 0 };
      settle(key);
      backfillBlocks(key);
      const all = read();
      const r = rec(all, key, page);
      const i = r.entries.findIndex(e => e.thread === String(threadId));
      if (i < 0) return { ok: true, changed: 0 };
      if (releaseOpen(r)) return { ok: false, code: 'release-open', say: RELEASE_SAY['release-open'] };
      const says = { ...(r.says || {}) };
      const keepSay = (to) => { if (to) says[threadId] = to; else delete says[threadId]; all[key] = { ...r, says }; write(all); };
      const thread = (page.threads || []).find(x => x.id === String(threadId));
      const e = thread ? entryOf({ page, thread, home: S, kind: store.kindOf(page) }) : { ok: false, why: 'no such comment' };
      if (!e.ok) return { ok: false, code: e.wait ? 'waiting' : 'not-entry', say: String(e.why || '') };
      const old = r.entries[i].block;
      const cur = exists(S, r) ? textOf(S, r) : null;
      const parts = cur === null ? null : splitNote(cur);
      const found = old && parts ? parts.body.split(old).length - 1 : 0;
      // TWO DIFFERENT REFUSALS: the note is not what this module last wrote (the owner edited it: `hand`), or it is and the earlier passage is still not to be found
      // exactly once (`lost`: say so, never blame the owner)
      if (found !== 1 || handEdited(S, r)) {
        const byHand = cur !== null && ((!!r.ours && sha(cur) !== r.ours) || handEdited(S, r));
        const why = byHand ? 'hand' : 'lost'; keepSay(why); return { ok: false, code: why === 'hand' ? 'hand-edited' : 'not-found', say: NOTE_SAY[why] };
      }
      const problem = guard(S, r.file);
      if (problem) return { ok: false, code: 'not-staged', say: problem };
      const entries = r.entries.map((x, k) => (k === i ? { ...x, generated: e.generated, silent: e.silent, block: e.block } : x));
      const front = withoutKeyBlocks(parts.front);
      front.push(...keyLinesOf(entries, promptsOf(r, cur)));
      const body = parts.body.split(old).join(e.block);
      const text = `---\n${front.join('\n')}\n---\n${body}\n`;
      if (text.length > NOTE_LIMITS.noteChars) return { ok: false, code: 'too-long', say: 'the note would be longer than it may be' };
      const bad = put(S, r, text, `Notes on a saved document: ${r.title} (a passage written again${r.phase === 'published' ? ', draft change to a published post' : ', draft'})`);
      if (bad) return { ok: false, code: 'not-staged', say: bad };
      r.entries = entries;
      r.ours = sha(text);
      all[key] = r;
      delete says[threadId]; if (r.phase === 'published') says[threadId] = 'published';
      all[key] = { ...r, says }; write(all);
      return { ok: true, changed: 1, ...(r.phase === 'published' ? { say: NOTE_SAY.published } : {}) };
    })();
  }
  const refresh = (key, threadId) => serial(key, () => refreshNow(key, threadId));
  /** The sentence a thread says about its note's entry after a rerun ('' : nothing to say). */
  function noteSay(key, threadId) {
    const r = read()[key];
    return r && r.says && NOTE_SAY[r.says[threadId]] ? NOTE_SAY[r.says[threadId]] : '';
  }

  /** The note's prompts choice (blyg_prompts: ONE value for the whole note, the site's own rule), remembered for this document. The note file, when there is one,
   *  is rewritten (its key lines only) and committed as a draft; on a published note that is the draft side, and the choice reaches the site at the next publish. */
  async function setPromptsNow(key, to) {
    {
      if (!PROMPT_MODES.includes(to)) return { ok: false, code: 'bad-prompts' };
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown' };
      const all = read();
      const r = rec(all, key, page);
      const S = home();
      const cur = S && exists(S, r) ? textOf(S, r) : null;
      const parts = cur === null ? null : splitNote(cur);
      if (S && parts && promptsOf(r, cur) !== to) {
        if (releaseOpen(r)) return { ok: false, code: 'release-open', say: RELEASE_SAY['release-open'] };
        if (handEdited(S, r)) return { ok: false, code: 'cannot-add-outside', say: RELEASE_SAY['cannot-add-outside'] || 'Your notes were edited by hand, so this was not changed.' };
        const problem = guard(S, r.file);
        if (problem) return { ok: false, code: 'not-staged', say: problem };
        // (a published note is changed by its one line alone, every other byte kept, so the republish of only the prompts is exactly that; a draft is rebuilt as before)
        const front = withoutKeyBlocks(parts.front);
        front.push(...keyLinesOf(r.entries, to));
        const rebuilt = `---\n${front.join('\n')}\n---\n${parts.body}\n`;
        const one = r.phase === 'published' ? withPrompts(cur, to) : null;
        const text = one && one.ok ? one.text : rebuilt;
        const bad = put(S, r, text, `Notes on a saved document: ${r.title} (prompts ${to})`);
        if (bad) return { ok: false, code: 'not-staged', say: bad };
        r.ours = sha(text);
      }
      all[key] = { ...r, prompts: to };
      write(all);
      return { ok: true, prompts: to };
    }
  }
  const setPrompts = (key, to) => serial(key, () => setPromptsNow(key, to));
  /** THE PROMPTS OF A PUBLISHED NOTE, republished on their own ("Show the prompts" / "Hide the prompts"): the choice is written into the note as a
   *  draft change (setPromptsNow, with its refusals: being published, edited by hand, the site busy), then the note's publish is queued as an edit
   *  whose plan (below) is this change alone: the same text, the same version, the program's own changelog line, nobody told (blyg-run RUN_MENTIONS).
   *  Refused while the note holds comments that are not published yet (they would go out with it; the choice then goes out with them). →
   *  { ok: true, queued, id } | { ok: false, code, say } */
  function republishPrompts(key, to) {
    return serial(key, async () => {
      if (!PROMPT_MODES.includes(to)) return { ok: false, code: 'bad-prompts' };
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown', say: 'That book or paper is no longer in your library.' };
      const S = home();
      if (!S) return { ok: false, code: 'no-site', say: RELEASE_SAY['no-site'] };
      settle(key);
      const r0 = rec(read(), key, page);
      if (r0.phase !== 'published' || !r0.id || !exists(S, r0)) return { ok: false, code: 'not-published', say: 'These notes are not published yet: choose the prompts, then publish them.' };
      if (releaseOpen(r0)) return { ok: false, code: 'release-open', say: RELEASE_SAY['release-open'] };
      if (handEdited(S, r0)) return { ok: false, code: 'cannot-add-outside', say: RELEASE_SAY['cannot-add-outside'] };
      if (r0.entries.length > (r0.published ? r0.published.entries || 0 : 0)) return { ok: false, code: 'unpublished-entries', say: 'These notes hold comments that are not published yet, so the choice goes out with them.' };
      if (promptsOf(r0, textOf(S, r0)) === to) return { ok: false, code: 'unchanged', say: `The prompts are already ${to === 'shown' ? 'shown' : 'hidden'}.` };
      const set = await setPromptsNow(key, to);
      if (!set.ok) return set;
      const all = read();
      const r = rec(all, key, page);
      const q = await press({ key, label: r.title });
      if (!q || !q.ok) return { ok: false, code: 'queue-refused', say: RELEASE_SAY['queue-refused'], why: String((q && q.error) || '').slice(0, 200) };
      r.release = { entry: String(q.queued.id), kind: 'edit', entries: r.entries.length, at: now().toISOString(), prompts: to };
      all[key] = r;
      write(all);
      return { ok: true, queued: q.queued, id: r.id };
    });
  }
  /** The record key of the PUBLISHED note with this blyg id ('' when none: an ordinary post). */
  function byNoteId(id) {
    const all = read();
    for (const [k, v] of Object.entries(all)) if (v && v.phase === 'published' && v.id && v.id === id) return k;
    return '';
  }
  /** Try the comments that were waiting (an agent passage not written yet, a site that was busy). */
  function flush(key) {
    const r = read()[key];
    return r && r.pending && r.pending.length ? append(key, r.pending[r.pending.length - 1]) : Promise.resolve({ ok: true, added: 0 });
  }

  // ---- PUBLISHING ----
  /** The owner's Publish for the comment in `threadId`: it is added to the note (a draft entry, always first, so nothing is lost whatever follows),
   *  then the note's publish is put in the queue. → { ok: true, queued } | { ok: false, code, say, kept } — `kept`: the comment is in the note as a draft. */
  function release(key, threadId) {
    return serial(key, async () => {
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown', say: 'That book or paper is no longer in your library.' };
      const S = home();
      if (!S) return { ok: false, code: 'no-site', say: RELEASE_SAY['no-site'] };
      settle(key);
      const edited = handEdited(S, rec(read(), key, page));
      const a = await appendNow(key, threadId);
      if (!a.ok) return { ok: false, code: a.code, say: RELEASE_SAY[a.code] || a.say, kept: a.code === 'release-open' };
      const all = read();
      const r = rec(all, key, page);
      if (edited) return { ok: false, code: 'cannot-add-outside', say: RELEASE_SAY['cannot-add-outside'], kept: true };
      const q = await press({ key, label: r.title });
      if (!q || !q.ok) return { ok: false, code: 'queue-refused', say: RELEASE_SAY['queue-refused'], why: String((q && q.error) || '').slice(0, 200), kept: true };
      r.release = { entry: String(q.queued.id), kind: r.phase === 'draft' ? 'new' : 'edit', entries: r.entries.length, at: now().toISOString() };
      all[key] = r;
      write(all);
      return { ok: true, queued: q.queued };
    });
  }
  /** WHAT THE RUN IS TO PUBLISH, asked for when the entry's turn comes (blyg-run startLibrary). The note as it is then:
   *    new   the first publish: a NEW file made from the draft (a fresh id and name, `released:` today, no `library_key`), so the draft is untouched
   *    edit  a later one: the published file as it is on wip (appends are already committed there), version + 1
   *  → { ok: true, kind, rel, text, title, id, permalink, version, generated, changelog } | { ok: false, code, say } */
  function plan(key) {
    return serial(key, async () => {
      const page = pageOf(key);
      const S = home();
      if (!page || !S) return { ok: false, code: 'no-site', say: RELEASE_SAY['no-site'] };
      const all = read();
      const r = rec(all, key, page);
      if (!r.release) return { ok: false, code: 'queue-refused', say: 'This publish is no longer wanted.' };
      const cur = textOf(S, r);
      if (cur === null) return { ok: false, code: 'cannot-add-changed', say: RELEASE_SAY['cannot-add-changed'] };
      const generated = r.entries.flatMap(e => e.generated || []);
      if (r.phase === 'published') {
        if (handEdited(S, r)) return { ok: false, code: 'cannot-add-changed', say: RELEASE_SAY['cannot-add-changed'] };
        // (a republish of only the prompts: the post keeps its version, as the site makes none for it, and says so in its own words)
        const po = PROMPT_MODES.includes(r.release.prompts);
        return { ok: true, kind: 'edit', rel: r.file, text: cur, title: r.title, id: r.id, permalink: `/b/${r.id}`, version: (r.published ? r.published.version : 1) + (po ? 0 : 1), generated,
          changelog: po ? promptsChangelog(r.release.prompts) : 'Added to the notes.', change: po ? 'prompts' : 'words' };
      }
      const parts = splitNote(cur);
      if (!parts) return { ok: false, code: 'cannot-add-changed', say: RELEASE_SAY['cannot-add-changed'] };
      const day = dayOf(now(), S.timezone);
      // (the same new file and id on a retry: chosen once, kept in the record)
      if (!r.release.file) {
        const taken = new Set((fs.existsSync(S.folder) ? fs.readdirSync(S.folder) : []).map(n => n.replace(/\.md$/, '')));
        const slug = uniqueSlug(slugOf(r.title, { date: day }), taken);
        r.release.file = rel(S, filenameFor(S.filename, { slug, date: day }));
        r.release.id = newBlygId();
        r.release.draft_sha = sha(cur);
        all[key] = r; write(all);
      }
      const slug = path.basename(r.release.file, '.md');
      const created = (parts.front.find(l => /^created:/.test(l)) || '').replace(/^created:\s*/, '') || day;
      const front = renderFront(S.template || DEFAULT_TEMPLATE, { title: r.title, created, released: day, slug, id: r.release.id, keyLines: keyLinesOf(r.entries, promptsOf(r, cur)) });
      setLine(front, /^title:/, titleLine(r.title));
      const text = `---\n${front.join('\n')}\n---\n${parts.body}\n`;
      return { ok: true, kind: 'new', rel: r.release.file, text, title: r.title, id: r.release.id, permalink: `/b/${r.release.id}`, version: 1, generated, changelog: '' };
    });
  }
  /** The run went live (blyg-run finish): the note's phase, file and address move on now (the queue entry would say the same, later). */
  function published(key, facts) { return settle(key, facts || {}); }

  /** The owner's title for the note: kept; the note's `title:` line is rewritten (same file, same entries) when the note exists. */
  function setTitle(key, title) {
    return serial(key, async () => {
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown' };
      const t = plain(title).slice(0, NOTE_LIMITS.titleChars);
      if (!t) return { ok: false, code: 'bad-title', say: 'A note needs a title.' };
      const all = read();
      const r = rec(all, key, page);
      const S = home();
      if (S && exists(S, r)) {
        if (releaseOpen(r)) return { ok: false, code: 'not-staged', say: 'your notes are being published: rename them when that is done' };
        const problem = guard(S, r.file);
        if (problem) return { ok: false, code: 'not-staged', say: problem };
        const edited = handEdited(S, r);
        const cur = splitNote(fs.readFileSync(path.join(S.top, r.file), 'utf8'));
        if (!cur) return { ok: false, code: 'not-a-note', say: 'your note no longer has front matter: it was not changed' };
        const front = setLine(cur.front.slice(), /^title:/, titleLine(t));
        const text = `---\n${front.join('\n')}\n---\n${cur.body}\n`;
        const bad = put(S, r, text, `Notes on a saved document: new title (${r.phase === 'published' ? 'draft change to a published post' : 'draft, not published'})`);
        if (bad) return { ok: false, code: 'not-staged', say: bad };
        if (!edited) r.ours = sha(text);
      }
      all[key] = { ...r, title: t };
      write(all);
      return { ok: true, title: t };
    });
  }
  /** The record key of the note a file belongs to (found again whatever its title or name): the sidecar. */
  function find(fileName) {
    const all = read();
    for (const [k, v] of Object.entries(all)) if (v.file && path.basename(v.file) === fileName) return k;
    return '';
  }
  /** A publish run finished (or the site is free): settle every note whose publish ended, clean up, and try every note's waiting comments. */
  function flushAll() {
    for (const k of Object.keys(read())) { try { settle(k); const S = home(); if (S) cleanStale(k, S); } catch (e) { console.warn(`[library-notes] settle: ${String((e && e.message) || e).slice(0, 120)}`); } }
    return Promise.all(Object.keys(read()).filter(k => (read()[k].pending || []).length).map(k => flush(k)));
  }
  return { status, setWhere, setAdd, setTitle, setPrompts, republishPrompts, byNoteId, append, refresh, noteSay, release, plan, published, flush, flushAll, find, identifierOf, slugFor };
}
