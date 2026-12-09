// library-notes.mjs — ONE RUNNING NOTE PER SAVED BOOK OR PAPER, a DRAFT in the owner's site checkout.
//
// What it is. The owner reads a book or a paper through the Hub and comments on passages; with the option on ("Add to my notes on this book"),
// each comment ALSO becomes an entry at the end of one note about that document, in the order the comments are made: the passage as a block
// quote, the citation under it, then the owner's words. The note is the owner's own writing: the agents' replies in the thread are NOT
// appended (an agent passage the owner asked for with /tk in their own comment is, as the note writer writes it everywhere else).
//
// What it is NOT. It is never published from here and never reaches a feed: the note has NO `released:` line (a draft: the site's private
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
import { validateHome, filenameFor, draftsUrlFor, minimalEnv } from './blyg-home.mjs';
import { DEFAULT_TEMPLATE, DEFAULT_PROMPTS, ESCAPES, DEFAULT_ESCAPE, blygKeyLines, renderFront, ownText, quoteBlock, isPublishableMsg, slugOf, uniqueSlug, newBlygId, dayOf, yamlString, clean } from './blyg-note.mjs';

/** Whether a comment goes into the document's note: ONE field, one named list, changed only by setAdd. `unasked`: the owner has not said. */
export const ADD_CHOICES = Object.freeze(['unasked', 'on', 'off']);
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
    const n = Number(thread && thread.chapter_no) > 0 ? `ch. ${Number(thread.chapter_no)}` : '';
    const chapter = plain((thread && thread.section) || '');
    const where = [n, chapter].filter(Boolean).join(', ');
    if (where) parts.push(where);
    return parts.length ? `— ${parts.join(', ')}` : '';
  }
  const pg = Number(thread && (thread.page || thread.page_number));
  if (pg > 0) parts.push(`p. ${pg}`);
  const id = identifierOf(page);
  const line = parts.join(', ');
  const link = id ? `[${id.label}](${id.url})` : '';
  return line || link ? `— ${[line, link].filter(Boolean).join(' · ')}` : '';
}

/** One comment as the entry the note gets. → { ok: true, block, generated, silent } | { ok: false, why, wait? } (`wait`: an agent passage not written yet: ask again later) */
export function entryOf({ page, thread, home, kind }) {
  const first = (thread.msgs || []).find(m => m && m.kind !== 'tools');
  if (!isPublishableMsg(first)) return { ok: false, why: 'a comment addressed to an agent, or not typed by you, is not added to your notes' };
  const escape = ESCAPES.includes(home && home.escape) ? home.escape : DEFAULT_ESCAPE;
  const r = ownText(first, { escape, titleFrom: 'words' });
  if (r.blocked.length) return { ok: false, why: r.blocked[0], wait: r.blocked.some(b => /not written yet/.test(b)) };
  const words = r.parts ? r.parts.filter(Boolean).join('\n\n') : r.text;
  if (!words) return { ok: false, why: 'that comment has no words' };
  const quote = clean(thread.quote).trim();
  const cite = quote ? citationOf(page, thread, kind) : '';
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
const titleLine = t => `title: ${yamlString(t)}`;
function setLine(front, re, line) {
  const at = front.findIndex(l => re.test(l));
  if (at >= 0) front[at] = line; else front.push(line);
  return front;
}
function keyLinesOf(entries) {
  const generated = entries.flatMap(e => e.generated || []);
  const silent = [...new Set(entries.flatMap(e => e.silent || []))];
  return blygKeyLines({ generated, silentLinks: silent, prompts: DEFAULT_PROMPTS });
}

/** createLibraryNotes({ store, home, now, git, siteBusy }) → { status, setOptions, setAdd, append, flush, find }. */
export function createLibraryNotes({ store, home = () => { const v = validateHome(store.readConfig().blyg_home); return v.ok ? v.settings : null; }, now = () => new Date(),
  dir = store.DIR, git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', env: minimalEnv([]), stdio: ['ignore', 'pipe', 'pipe'], timeout: 20_000 }),
  siteBusy = top => { try { return fs.existsSync(path.join(top, '.git', 'blyg-publish.lock')); } catch { return false; } } } = {}) {
  const file = path.join(dir, 'library-notes.json');
  const read = () => readJson(file, {}) || {};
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
  const docTitle = page => oneLine((page.article_meta && page.article_meta.title) || page.title || '');
  const rec = (all, key, page) => ({ refused: [], ...(all[key] || { file: '', id: '', title: defaultTitle(docTitle(page)), add: 'unasked', entries: [], pending: [] }) });
  const rel = (S, name) => path.relative(S.top, path.join(S.folder, name));
  const exists = (S, r) => !!r.file && fs.existsSync(path.join(S.top, r.file));

  /** What the reader shows. → { available, title, add, exists, file, url, entries } — `available` false when no site is set up (the option is absent). */
  function status(key) {
    const page = pageOf(key);
    if (!page) return { code: 'unknown' };
    const S = home();
    if (!S) return { available: false };
    const r = rec(read(), key, page);
    const has = exists(S, r);
    const url = has && S.drafts_url && r.id ? draftsUrlFor(S.drafts_url, { permalink: `/b/${r.id}`, slug: path.basename(r.file, '.md'), id: r.id }) : '';
    // (once the note exists, the option is on unless the owner said off; before, it is asked)
    const add = r.add === 'unasked' && has ? 'on' : r.add;
    // a comment waiting (the site was busy, a passage not written yet) is tried again whenever the reader asks, if the site is free now: no timer
    if (r.pending.length && !queues.has(key) && !siteBusy(S.top)) flush(key).then(x => { if (x && x.ok === false && x.say) console.warn(`[library-notes] retry: ${x.say}`); }).catch(() => {});
    return { available: true, kind: store.kindOf(page), title: r.title, add, exists: has, file: has ? path.basename(r.file) : '', ...(url ? { url } : {}), entries: r.entries.length, pending: r.pending.length, refused: r.refused.length, ...(r.refused.length ? { refused_why: r.refused[r.refused.length - 1].why } : {}) };
  }
  function setAdd(key, to) {
    if (!ADD_CHOICES.includes(to) || to === 'unasked') return { code: 'bad-add' };
    const page = pageOf(key);
    if (!page) return { code: 'unknown' };
    const all = read();
    all[key] = { ...rec(all, key, page), add: to };
    write(all);
    return { ok: true };
  }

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
  function newNoteText(S, r, page, key, entries, blocks) {
    const day = dayOf(now(), S.timezone);
    const front = renderFront(S.template || DEFAULT_TEMPLATE, { title: r.title, created: day, released: day, slug: path.basename(r.file, '.md'), id: r.id, keyLines: keyLinesOf(entries) })
      .filter(l => !/^released:/.test(l));
    setLine(front, /^title:/, titleLine(r.title));
    front.push(`library_key: "${key}"`);
    return `---\n${front.join('\n')}\n---\n${blocks.join('\n\n')}\n`;
  }

  /** Add the comment in thread `threadId` to the document's note. → { ok, added, file? } | { ok: false, code, say } — idempotent per thread. */
  function append(key, threadId) {
    return serial(key, async () => {
      const page = pageOf(key);
      if (!page) return { ok: false, code: 'unknown', say: 'That book or paper is no longer in your library.' };
      if (!THREAD_RE.test(String(threadId))) return { ok: false, code: 'bad-thread', say: 'no such comment' };
      const S = home();
      if (!S) return { ok: false, code: 'no-site', say: 'No site is set up for your notes.' };
      const all = read();
      const r = rec(all, key, page);
      const queue = [...new Set([...r.pending, String(threadId)])].filter(t => !r.entries.some(e => e.thread === t));
      if (!queue.length) return { ok: true, added: 0, file: r.file ? path.basename(r.file) : '' };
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
        const taken = new Set((fs.existsSync(S.folder) ? fs.readdirSync(S.folder) : []).map(n => n.replace(/\.md$/, '')));
        const slug = uniqueSlug(slugOf(r.title, { date: day }), taken);
        r.file = rel(S, filenameFor(S.filename, { slug, date: day }));
        r.id = r.id || newBlygId();
      }
      abs = path.join(S.top, r.file);
      const problem = guard(S, r.file);
      if (problem) { r.pending = [...new Set([...r.pending, ...made.map(m => m.thread)])].slice(-NOTE_LIMITS.pending); if (!hadFile) { r.file = ''; r.id = ''; } all[key] = r; write(all); return { ok: false, code: 'not-staged', say: problem }; }
      const entries = [...r.entries, ...made.map(m => ({ thread: m.thread, generated: m.generated, silent: m.silent }))];
      let text;
      if (!hadFile) text = newNoteText(S, r, page, key, entries, made.map(m => m.block));
      else {
        const cur = splitNote(fs.readFileSync(abs, 'utf8'));
        if (!cur) return { ok: false, code: 'not-a-note', say: 'your note no longer has front matter: it was not changed' };
        const front = withoutKeyBlocks(cur.front);
        front.push(...keyLinesOf(entries));
        text = `---\n${front.join('\n')}\n---\n${[cur.body, ...made.map(m => m.block)].filter(Boolean).join('\n\n')}\n`;
      }
      if (text.length > NOTE_LIMITS.noteChars) return { ok: false, code: 'too-long', say: 'the note would be longer than it may be' };
      const bad = put(S, r, text, `Notes on a saved document: ${r.title} (draft, not published)`);
      if (bad) { r.pending = [...new Set([...r.pending, ...made.map(m => m.thread)])].slice(-NOTE_LIMITS.pending); if (!hadFile) { r.file = ''; r.id = ''; } all[key] = r; write(all); return { ok: false, code: 'not-staged', say: bad }; }
      r.entries = entries;
      r.pending = r.pending.filter(t => !made.some(m => m.thread === t));
      all[key] = r;
      write(all);
      return { ok: true, added: made.length, file: path.basename(r.file) };
    });
  }
  /** Try the comments that were waiting (an agent passage not written yet, a site that was busy). */
  function flush(key) {
    const r = read()[key];
    return r && r.pending && r.pending.length ? append(key, r.pending[r.pending.length - 1]) : Promise.resolve({ ok: true, added: 0 });
  }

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
        const problem = guard(S, r.file);
        if (problem) return { ok: false, code: 'not-staged', say: problem };
        const cur = splitNote(fs.readFileSync(path.join(S.top, r.file), 'utf8'));
        if (!cur) return { ok: false, code: 'not-a-note', say: 'your note no longer has front matter: it was not changed' };
        const front = setLine(cur.front.slice(), /^title:/, titleLine(t));
        const bad = put(S, r, `---\n${front.join('\n')}\n---\n${cur.body}\n`, `Notes on a saved document: new title (draft, not published)`);
        if (bad) return { ok: false, code: 'not-staged', say: bad };
      }
      all[key] = { ...r, title: t };
      write(all);
      return { ok: true, title: t };
    });
  }
  /** The record key of the note a file belongs to (found again whatever its title or name): the sidecar, else the note's own front matter. */
  function find(fileName) {
    const all = read();
    for (const [k, v] of Object.entries(all)) if (v.file && path.basename(v.file) === fileName) return k;
    return '';
  }
  /** A publish run finished (or the site is free): try every note's waiting comments. */
  function flushAll() { return Promise.all(Object.keys(read()).filter(k => (read()[k].pending || []).length).map(k => flush(k))); }
  return { status, setAdd, setTitle, append, flush, flushAll, find, identifierOf };
}
