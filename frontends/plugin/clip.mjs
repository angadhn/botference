// clip.mjs — PASTE A LINK: the owner pastes an article's address into the hosted Hub; the Hub's `clip` route sends it here; this
// companion fetches the page, takes the article out of it with Defuddle (the open-source extractor Obsidian Web Clipper uses, by
// kepano), writes it as a Web Clipper markdown file into the owner's clippings folder and adds the file to a collection. From there it
// is an ordinary clipping (clippings.mjs): the same list, the same id, the same pages, the same Read / Unread in the Hub.
//
// THE ONE WAY TO THE WEB is netguard.mjs's guardedGet: http and https only, never an address on this computer or its private network
// (judged by address, every address the name has, again at every redirect), a time limit, a size limit (a bigger page is refused, not
// cut: an article cut short is not that article). Defuddle is told not to fetch anything itself (`useAsync: false` and a `fetch` that
// always fails): its extractors can call third-party APIs, which would be a second, unguarded way out.
//
// A JOB, because fetching and extracting may take longer than the Hub's 8 s request: `clip` answers at once with a job id (a link
// already clipped answers `saved` at once), and `clip-job` says how it is going. A JOB'S STATE, one field (`job.state`), moved only by
// moveClipJob, which refuses a move CLIP_JOB_MOVES does not list:
//   fetching    the page is being asked for (a link already clipped goes straight to saved)
//   extracting  the page is in hand; the article is being taken out and written
//   saved       the clipping is in the folder and in its collection (or was already: `existing`); final
//   failed      nothing was written (`why`, one of CLIP_FAILURES); final
// Jobs are in memory only, one at a time, forgotten after CLIP_LIMITS.keepMs; a restart forgets them, which is harmless (the file is
// the record, and a link clipped twice is the same clipping).
//
// THE FILE is Web Clipper's: front matter (title, source, author, published, created, description, tags) then the markdown. Its name is
// plain (clippings.mjs plainName) from the title, de-duplicated; it is made with O_EXCL, so another file is never written over.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { guardedGet, FetchTrouble } from './netguard.mjs';
import { CLIPPING_LIMITS, PASTE_COLLECTION, plainName, canonicalSourceOf, listClippings, clippingId, filesWithSource, loadClipping } from './clippings.mjs';

export const CLIP_JOB_STATES = Object.freeze(['fetching', 'extracting', 'saved', 'failed']);
export const CLIP_JOB_MOVES = Object.freeze({
  fetching: Object.freeze(['extracting', 'saved', 'failed']),   // (fetching → saved: the link was already clipped)
  extracting: Object.freeze(['saved', 'failed']),
  saved: Object.freeze([]),
  failed: Object.freeze([]),
});
export const OPEN_CLIP_STATES = Object.freeze(['fetching', 'extracting']);
export class IllegalClipMove extends Error {}
export function moveClipJob(job, to, facts = {}) {
  if (!CLIP_JOB_STATES.includes(to)) throw new Error(`clip job: no such state ${String(to).slice(0, 20)}`);
  if (!CLIP_JOB_MOVES[job.state] || !CLIP_JOB_MOVES[job.state].includes(to)) throw new IllegalClipMove(`clip job: cannot go from ${job.state} to ${to}`);
  Object.assign(job, facts, { state: to });
  return job;
}

export const CLIP_LIMITS = Object.freeze({
  urlChars: 2048,
  pageBytes: 3 * 1024 * 1024,   // the page as fetched
  fetchMs: 15000,
  minWords: 150,                // fewer is not an article (or a paywall's teaser)
  open: 3,                      // jobs not finished at once
  perHour: 30,
  keepMs: 10 * 60 * 1000,
  fileChars: 100,               // the file name, before ".md"
  descriptionChars: 500,
});

/** Why a job failed, one code each, with the sentence the Hub may show as it is. */
export const CLIP_FAILURES = Object.freeze({
  'not-set-up': 'Clippings are not set up on your computer (the “clippings” setting), so a link cannot be saved.',
  'bad-address': 'That is not a web address (it must start with http:// or https://).',
  'not-allowed': 'Your computer will not fetch that address: it is on this computer or a private network.',
  unreachable: 'Your computer could not reach that page.',
  'timed-out': 'That page took too long to answer.',
  'page-refused': 'The site did not give the page (it answered with an error, or asked for a sign-in).',
  'not-a-page': 'That address is not a web page (it is a file or something else).',
  'too-big': 'That page is too big to clip.',
  'not-article': 'That page does not look like an article: there is too little text in it.',
  paywall: 'That page looks like it is behind a paywall: only a short teaser could be read, so nothing was saved.',
  'no-extractor': 'The article extractor (Defuddle) is not installed on your computer: run “npm install” in the companion’s frontends/plugin folder.',
  'extract-failed': 'The article could not be taken out of that page.',
  'collection-full': 'The collection for pasted links is full; make room in it (or name another with “paste_collection”) on your computer.',
  'file-too-big': 'The clipped article is too big to keep.',
  'write-failed': 'The clipping could not be written into your clippings folder.',
  busy: 'Your computer is already clipping other links; try again in a moment.',
  limit: 'Too many links pasted this hour; try again later.',
  internal: 'Something went wrong on your computer while clipping that link.',
});

// ---- the page → the article ------------------------------------------------------------------------------------------------------
const PAYWALL = /paywall|subscribe to (continue|read)|subscribers? only|already a subscriber|sign in to (continue|read)|"isAccessibleForFree"\s*:\s*(false|"False")|log in to read|create a free account to (continue|read)/i;
/** The page's text as a string: the charset the response or the page names, else UTF-8. */
export function pageText(buf, contentType = '') {
  const head = buf.subarray(0, 4096).toString('latin1');
  const label = (/charset=["']?([\w.-]+)/i.exec(contentType) || /<meta[^>]+charset=["']?([\w.-]+)/i.exec(head) || [])[1] || 'utf-8';
  try { return new TextDecoder(label).decode(buf); } catch { return buf.toString('utf8'); }
}
const oneLine = (s, n) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
/** Defuddle, loaded when first needed (the one third-party dependency; its absence is a refusal, not a crash). */
export async function loadDefuddle() {
  const mod = await import('defuddle/node');
  return async (html, url) => mod.Defuddle(html, url, { markdown: true, useAsync: false, fetch: () => Promise.reject(new Error('the clipper never lets the extractor fetch')) });
}

// ---- the file ----------------------------------------------------------------------------------------------------------------------
const q = s => `"${String(s).replace(/"/g, "'")}"`;
const dayOf = v => {
  const s = String(v || '');
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '';
};
/** The clipping file's text, as Obsidian Web Clipper writes one. */
export function clippingFile({ title, source, author, published, description, markdown, today }) {
  const authors = String(author || '').split(/\s*[,;]\s*|\s+and\s+/).map(a => oneLine(a, CLIPPING_LIMITS.authorChars)).filter(Boolean).slice(0, 10);
  const lines = ['---', `title: ${q(oneLine(title, CLIPPING_LIMITS.titleChars))}`, `source: ${q(source)}`];
  if (authors.length) lines.push('author:', ...authors.map(a => `  - ${q(`[[${a.replace(/[\[\]]/g, '')}]]`)}`));
  const d = dayOf(published);
  if (d) lines.push(`published: ${d}`);
  lines.push(`created: ${today}`);
  if (description) lines.push(`description: ${q(oneLine(description, CLIP_LIMITS.descriptionChars))}`);
  lines.push('tags:', '  - "clippings"', '---', '');
  return `${lines.join('\n')}\n${String(markdown).trim()}\n`;
}
/** A plain, readable file name from a title: no separator or character a file system or Obsidian link dislikes, never hidden. */
export function fileNameOf(title, taken = () => false) {
  let base = oneLine(title, 400).replace(/[\/\\:*?"<>|#^\[\]]/g, ' ').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '').slice(0, CLIP_LIMITS.fileChars).trim() || 'Clipped article';
  for (let n = 1; n < 1000; n++) {
    const name = `${base}${n > 1 ? ` ${n}` : ''}.md`;
    if (plainName(name) && !taken(name)) return name;
  }
  return `${base} ${crypto.randomBytes(3).toString('hex')}.md`;
}
/** The raw `clippings` setting with one file added to the named collection (made when missing): → { raw } | { problem: 'collection-full' }.
 *  Nothing else in it changes. */
export function withFileAdded(raw, collection, file) {
  const next = { ...raw, collections: (raw.collections || []).map(c => ({ ...c, files: Array.isArray(c.files) ? c.files.slice() : [] })) };
  let c = next.collections.find(x => x.name.trim() === collection);
  if (!c) {
    if (next.collections.length >= CLIPPING_LIMITS.collections) return { problem: 'collection-full' };
    c = { name: collection, files: [] };
    next.collections.push(c);
  }
  if (c.files.length >= CLIPPING_LIMITS.filesPerCollection) return { problem: 'collection-full' };
  if (!c.files.includes(file)) c.files.push(file);
  return { raw: next };
}

/** The raw `clippings` setting with the clipping whose id this is taken off every collection's list: → { raw, collections: [names] } or
 *  { problem: 'unknown' } when no LISTED file has that id. It only ever takes a name out of a `files` list: nothing is added, no file is
 *  touched (the file stays in the folder), and nothing else in the setting changes. */
export function withClippingRemoved(raw, id) {
  const collections = [];
  const next = { ...raw, collections: (raw.collections || []).map(c => {
    const files = Array.isArray(c.files) ? c.files : [];
    const kept = files.filter(f => clippingId(f) !== id);
    if (kept.length !== files.length) collections.push(c.name);
    return { ...c, files: kept };
  }) };
  return collections.length ? { raw: next, collections } : { problem: 'unknown' };
}

// ---- the clipper ---------------------------------------------------------------------------------------------------------------------
/**
 * deps: { settings() → validated clippings settings | null, rawSettings() → the raw `clippings` setting, saveSettings(raw) (writes it into
 * the config), get (netguard's guardedGet), extract (html, url) → Defuddle's answer, now(), log(line) }.
 * Every dependency is a seam for the tests.
 */
export function createClipper(deps = {}) {
  const now = () => (deps.now ? deps.now() : Date.now());
  const get = deps.get || guardedGet;
  const say = line => { try { (deps.log || (() => {}))(`clip: ${line}`); } catch { /* nowhere */ } };
  const jobs = new Map();
  let accepted = [];
  let runner = Promise.resolve();   // one job at a time, in order

  function finish(job, to, facts) {
    moveClipJob(job, to, facts);
    say(`${job.id.slice(0, 6)} ${to}${to === 'failed' ? ` ${job.why}` : ''}`);
    job.forget_at = now() + CLIP_LIMITS.keepMs;
    const t = setTimeout(() => jobs.delete(job.id), CLIP_LIMITS.keepMs);
    if (t.unref) t.unref();
  }
  const fail = (job, why) => finish(job, 'failed', { why });
  const existingFor = (settings, source) => {
    if (!source) return null;
    for (const c of listClippings(settings).collections) {
      const hit = c.clippings.find(x => x.source === source);
      if (hit) return { id: hit.id, title: hit.title, collection: c.name };
    }
    return null;
  };

  /** A clipping FILE already in the folder for this canonical address, listed or not (clippings.mjs filesWithSource): the same file is put
   *  back on the paste collection when it is on no list, and the clipping is answered with its id (the same id: the same read state).
   *  → { clipping } | { problem: a CLIP_FAILURES code } | null (no such file: go on and clip). */
  function adopt(settings, source) {
    const listed = existingFor(settings, source);
    if (listed) return { clipping: listed };
    const name = filesWithSource(settings, source)[0];
    if (!name) return null;
    const collection = settings.paste_collection || PASTE_COLLECTION;
    const added = withFileAdded(deps.rawSettings(), collection, name);
    if (added.problem) return { problem: added.problem };
    try { deps.saveSettings(added.raw); } catch { return { problem: 'write-failed' }; }
    const l = loadClipping(settings.folder, name, { substackHosts: settings.substack_hosts || [] });
    return { clipping: { id: clippingId(name), title: (l.facts && l.facts.title) || name.replace(/\.md$/i, ''), collection } };
  }
  const settle = (job, got) => (got.problem ? fail(job, got.problem) : finish(job, 'saved', { existing: true, clipping: got.clipping }));

  async function work(job) {
    try {
      const settings = deps.settings();
      if (!settings) return fail(job, 'not-set-up');
      let res;
      try {
        res = await get(job.url, { maxBytes: CLIP_LIMITS.pageBytes, timeoutMs: CLIP_LIMITS.fetchMs, accept: 'text/html,application/xhtml+xml;q=0.9', tooBig: 'refuse' });
      } catch (e) {
        const kind = e instanceof FetchTrouble ? e.kind : 'network';
        return fail(job, kind === 'refused' ? 'not-allowed' : kind === 'timeout' ? 'timed-out' : kind === 'too-big' ? 'too-big' : 'unreachable');
      }
      if (res.status < 200 || res.status >= 300) return fail(job, 'page-refused');
      if (!/html|xml/i.test(res.contentType || 'text/html')) return fail(job, 'not-a-page');
      // (the address as the page ended up at: a short link is the article's own address after its redirects)
      const source = canonicalSourceOf(res.url || job.url, { substackHosts: settings.substack_hosts }).url || job.source;
      const already = adopt(settings, source);
      if (already) return settle(job, already);
      moveClipJob(job, 'extracting');
      const html = pageText(res.body, res.contentType);
      let extract = deps.extract;
      if (!extract) { try { extract = await loadDefuddle(); } catch { return fail(job, 'no-extractor'); } }
      let got;
      try { got = await extract(html, res.url || job.url); } catch { return fail(job, 'extract-failed'); }
      const markdown = String((got && got.content) || '').trim();
      const words = (markdown.match(/\S+/g) || []).length;
      if (!markdown) return fail(job, PAYWALL.test(html) ? 'paywall' : 'not-article');
      if (words < CLIP_LIMITS.minWords) return fail(job, PAYWALL.test(html) ? 'paywall' : 'not-article');
      const today = new Date(now()).toISOString().slice(0, 10);
      const title = oneLine(got.title, CLIPPING_LIMITS.titleChars) || oneLine(new URL(source).hostname, 200);
      const file = clippingFile({ title, source, author: got.author, published: got.published, description: got.description, markdown, today });
      if (Buffer.byteLength(file) > CLIPPING_LIMITS.fileBytes) return fail(job, 'file-too-big');
      // the collection first (so a full one writes nothing), then the file, then the setting; a setting that cannot be saved takes the file back
      const collection = settings.paste_collection || PASTE_COLLECTION;
      const raw = deps.rawSettings();
      const name = fileNameOf(title, n => fs.existsSync(path.join(settings.folder, n)) || settings.collections.some(c => c.files.includes(n)));
      const added = withFileAdded(raw, collection, name);
      if (added.problem) return fail(job, added.problem);
      const at = path.join(settings.folder, name);
      try { fs.writeFileSync(at, file, { flag: 'wx', mode: 0o644 }); } catch { return fail(job, 'write-failed'); }
      try { deps.saveSettings(added.raw); } catch { try { fs.unlinkSync(at); } catch { /* left */ } return fail(job, 'write-failed'); }
      return finish(job, 'saved', { existing: false, clipping: { id: clippingId(name), title, collection } });
    } catch {
      if (OPEN_CLIP_STATES.includes(job.state)) fail(job, 'internal');
    }
  }

  return {
    /** A pasted address. → { ok, job, state } | { ok: false, status, error (a CLIP_FAILURES code) } */
    submit(rawUrl) {
      const settings = deps.settings();
      if (!settings) return { ok: false, status: 409, error: 'not-set-up' };
      const given = String(rawUrl == null ? '' : rawUrl).trim();
      const c = given.length <= CLIP_LIMITS.urlChars ? canonicalSourceOf(given, { substackHosts: settings.substack_hosts }) : { url: '' };
      if (!c.url) return { ok: false, status: 400, error: 'bad-address' };
      const t = now();
      accepted = accepted.filter(x => t - x < 3600 * 1000);
      if (accepted.length >= CLIP_LIMITS.perHour) return { ok: false, status: 429, error: 'limit' };
      if ([...jobs.values()].filter(j => OPEN_CLIP_STATES.includes(j.state)).length >= CLIP_LIMITS.open) return { ok: false, status: 429, error: 'busy' };
      accepted.push(t);
      const job = { id: crypto.randomBytes(12).toString('hex'), state: 'fetching', url: given, source: c.url, at: t };
      jobs.set(job.id, job);
      say(`${job.id.slice(0, 6)} fetching`);
      // a link already clipped is answered at once, with no fetch
      let already = null;
      try { already = adopt(settings, c.url); } catch { already = null; }
      if (already) settle(job, already);
      else runner = runner.then(() => work(job)).catch(() => {});
      return { ok: true, job: job.id, ...this.view(job.id) };
    },
    /** "Remove from Reading": take one LISTED clipping (by id) off every collection's list. The file stays in the folder; no reply record is
     *  touched. → { ok: true, collections } | { ok: false, status, error } */
    remove(id) {
      const settings = deps.settings();
      if (!settings) return { ok: false, status: 409, error: 'not-set-up' };
      const got = withClippingRemoved(deps.rawSettings(), String(id || ''));
      if (got.problem) return { ok: false, status: 404, error: 'unknown clipping' };
      try { deps.saveSettings(got.raw); } catch { return { ok: false, status: 500, error: 'write-failed' }; }
      say(`${String(id).slice(0, 6)} removed from ${got.collections.length} collection(s)`);
      return { ok: true, collections: got.collections };
    },
    /** The Hub's view of a job, or null (unknown or forgotten). */
    view(id) {
      const job = jobs.get(String(id || ''));
      if (!job || (job.forget_at && now() >= job.forget_at)) { if (job) jobs.delete(job.id); return null; }
      const v = { job: job.id, state: job.state };
      if (job.state === 'saved') { v.clipping = job.clipping; v.existing = !!job.existing; }
      if (job.state === 'failed') { v.why = job.why; v.say = CLIP_FAILURES[job.why] || ''; }
      return v;
    },
    /** (tests) let every accepted job finish */
    idle: () => runner,
  };
}
