// hub-posts.mjs — "Published" in the owner's Hub: list the owner's published short posts, read one, and rewrite ONE note's body (and
// its title line) without touching anything else of the file. Pure functions on text and on the notes folder; nothing here writes a
// file, runs a command or knows the queue (blyg-run.mjs writes the note and runs the publish).
//
// A POST is a note in the notes folder whose front matter has `blyg: true` and a `released:` date (a draft has no `released:`). The Hub
// names a post by its `blyg_id`, NEVER by a path: the path is found here, in the notes folder, and nothing the Hub says can name a file.
//
// WHAT THE OWNER SEES AND MAY CHANGE: the body (everything after the closing `---` line) and, if the front matter has a one-line
// `title:`, the title. Front matter is otherwise never shown and never changed: rewriteNote keeps every other byte of the file.
//
// THE HASH is the sha256 (hex) of the whole note as it is on disk. The Hub sends back the hash it loaded; the edit is refused when the
// note has another one now (STALE_SAY).
//
// WHAT IS NOT EDITED FROM THE HUB, one list (EDIT_REFUSALS, each with its sentence): a post with agent passages (`agents: on`, or
// `blyg_generated:`: the sidecar of fills is keyed to the body), a title that is not on one line, a body over POST_LIMITS.bodyBytes, a
// note that is not a plain file, and a note whose text on disk differs from what the checkout last committed (the owner's unfinished
// work must never be published by a fix of wording from the phone).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { isBlygId, PROMPT_MODES, promptsFactsOf } from './blyg-note.mjs';

export const POST_LIMITS = Object.freeze({
  bodyBytes: 12 * 1024,    // the body, as JSON encodes it, UTF-8: the signed request (16 KB, hub-link HUB_LINK_LIMITS.bodyBytes) also carries the title, the note and the envelope
  titleChars: 200, noteChars: 200,
  page: 30, pageMax: 60,   // posts in one list answer
  fileBytes: 256 * 1024,   // a note larger than this is never read here
  scan: 3000,              // notes looked at in one list
  offsetMax: 3000,
});
/** The size that counts: the body as JSON encodes it (a newline is two bytes, a quote two), as the signed request carries it. */
export const encodedBytes = s => Buffer.byteLength(JSON.stringify(String(s)));
export const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');

export const EDIT_REFUSALS = Object.freeze(['not-found', 'not-a-post', 'agents', 'title-shape', 'too-long', 'uncommitted', 'unreadable']);
export const EDIT_SAY = Object.freeze({
  'not-found': 'That post is not in your notes folder.',
  'not-a-post': 'That note is not a published post.',
  agents: 'This post holds agent passages, so it is edited on your computer, not from here.',
  'title-shape': 'This post\'s title is not on one line, so it is edited on your computer, not from here.',
  'too-long': `This post is longer than ${POST_LIMITS.bodyBytes / 1024} KB, so it is edited on your computer, not from here.`,
  uncommitted: 'This note has changes on your computer that are not committed yet, so it is not edited from here. Commit or put them back first.',
  unreadable: 'This note cannot be read as a plain file.',
});
export const STALE_SAY = 'This post changed since you opened it. Reload it to see the current words.';
export const UNCHANGED_SAY = 'Nothing has changed: the words are as they were.';
export const BAD_FIELD_SAY = Object.freeze({
  body: 'The post must have some words.', 'body-big': `The post is longer than ${POST_LIMITS.bodyBytes / 1024} KB.`,
  title: `The title must be on one line, at most ${POST_LIMITS.titleChars} characters.`, 'title-none': 'This post has no title line to change.',
  note: `The changelog note must be one line of at most ${POST_LIMITS.noteChars} characters, starting with a letter or digit, with no < or >.`,
});

const FENCE = /^---[ \t]*$/;
/** Splits a note: { fm (the front matter INCLUDING both fences and the newline after the closing one), body, eol } or null when the file
 *  has no front matter. `eol` is the file's own line ending ("\n", or "\r\n" when its first line ends so). */
export function splitNote(text) {
  const t = String(text);
  const eol = /^[^\n]*\r\n/.test(t) ? '\r\n' : '\n';
  const lines = t.split('\n');
  if (!FENCE.test(lines[0].replace(/\r$/, ''))) return null;
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (FENCE.test(lines[i].replace(/\r$/, ''))) { end = i; break; }
  if (end < 0) return null;
  const head = lines.slice(0, end + 1).join('\n') + (end + 1 < lines.length ? '\n' : '');
  return { fm: head, body: lines.slice(end + 1).join('\n'), eol };
}
const fmLine = (fm, key) => { const m = new RegExp(`^${key}:[ \\t]*(.*?)[ \\t]*\\r?$`, 'm').exec(fm); return m ? m[1] : null; };
const unquote = v => {
  const s = String(v);
  if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') { try { return JSON.parse(s); } catch { return null; } }
  if (s.length >= 2 && s[0] === "'" && s[s.length - 1] === "'") return s.slice(1, -1).replace(/''/g, "'");
  return s;
};
/** The title line as it can be edited: { present, editable, value } — `present` false: no `title:` line; `editable` false: it is there
 *  but is not a one-line scalar (a block scalar, a flow, a continued line), so it is left alone. */
export function titleOf(fm) {
  const raw = fmLine(fm, 'title');
  if (raw === null) return { present: false, editable: false, value: '' };
  if (raw === '' || /^[|>&*!{[]/.test(raw) || /^["'].*[^"']$/.test(raw) && !/^(".*"|'.*')$/.test(raw)) return { present: true, editable: false, value: '' };
  const value = unquote(raw);
  if (value === null) return { present: true, editable: false, value: '' };
  // (a plain scalar that carries a comment or continues on the next line is not one line of title)
  if (!/^["']/.test(raw) && /\s#/.test(raw)) return { present: true, editable: false, value: '' };
  const next = fm.slice(fm.search(/^title:/m)).split('\n')[1] || '';
  if (/^[ \t]+\S/.test(next) && !/^["']/.test(raw)) return { present: true, editable: false, value: '' };
  return { present: true, editable: true, value };
}
const flat = s => String(s).replace(/\s+/g, ' ').trim();
const words = (s, n = 10) => flat(String(s).replace(/^[\s>#*_`-]+/gm, ' ').replace(/[*_`]/g, '')).split(' ').slice(0, n).join(' ').slice(0, 90);
const dateOf = v => { const m = /\d{4}-\d{2}-\d{2}/.exec(String(v || '')); return m ? m[0] : ''; };

/** Reads a note's text as a post: → { ok:true, id, permalink, date, title:{present,editable,value}, body, label, agents } | { ok:false, code }. */
export function parseNote(text) {
  const parts = splitNote(text);
  if (!parts) return { ok: false, code: 'not-a-post' };
  const { fm, body } = parts;
  const blyg = fmLine(fm, 'blyg'), released = fmLine(fm, 'released');
  if (!(blyg !== null && /^["']?true["']?$/i.test(blyg)) || !released || !unquote(released) || !dateOf(unquote(released))) return { ok: false, code: 'not-a-post' };
  const id = String(unquote(fmLine(fm, 'blyg_id') || '') || '');
  if (!isBlygId(id)) return { ok: false, code: 'not-a-post' };
  const agentsKey = fmLine(fm, 'agents');
  const agents = (agentsKey !== null && /^["']?(on|true|yes)["']?$/i.test(agentsKey)) || /^blyg_generated:/m.test(fm);
  const title = titleOf(fm);
  return { ok: true, id, permalink: String(unquote(fmLine(fm, 'permalink') || '') || ''), date: dateOf(unquote(released)),
    created: dateOf(unquote(fmLine(fm, 'created') || '')), title, body, label: title.value || words(body), agents };
}

/** The notes of the folder that are posts, newest first: { rel, id, date, label, title, permalink }. Reads only `*.md` files that are
 *  plain files of at most POST_LIMITS.fileBytes; a note that is no post, or whose id another note carries too, is left out. */
export function postsIn({ top, folder }) {
  let names = [];
  try { names = fs.readdirSync(folder).filter(n => n.endsWith('.md')).sort().slice(0, POST_LIMITS.scan); } catch { return []; }
  const found = [];
  for (const n of names) {
    const abs = path.join(folder, n);
    let st; try { st = fs.lstatSync(abs); } catch { continue; }
    if (!st.isFile() || st.isSymbolicLink() || st.size > POST_LIMITS.fileBytes) continue;
    let text; try { text = fs.readFileSync(abs, 'utf8'); } catch { continue; }
    const p = parseNote(text);
    if (!p.ok) continue;
    const f = promptsFactsOf(text);
    found.push({ rel: path.relative(top, abs).split(path.sep).join('/'), id: p.id, date: p.date, created: p.created, label: p.label, titled: p.title.present, permalink: p.permalink, mtime: st.mtimeMs,
      prompts: f.prompts, agent_text: p.agents || f.agent_text });
  }
  const count = new Map();
  for (const f of found) count.set(f.id, (count.get(f.id) || 0) + 1);
  return found.filter(f => count.get(f.id) === 1)
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.created < b.created ? 1 : a.created > b.created ? -1 : b.mtime - a.mtime));
}

/** One page of the list: → { posts: [{ id, label, date, permalink, titled }], total, next } (`next`: the offset of the next page, or null). */
export function listPosts({ top, folder, offset = 0, limit = POST_LIMITS.page }) {
  const all = postsIn({ top, folder });
  const o = Number.isInteger(offset) && offset > 0 ? Math.min(offset, POST_LIMITS.offsetMax) : 0;
  const n = Number.isInteger(limit) ? Math.max(1, Math.min(limit, POST_LIMITS.pageMax)) : POST_LIMITS.page;
  // (`prompts` and `agent_text`: the post's choice, and whether it holds an agent passage: what the Hub's "Show the prompts" is drawn from)
  const posts = all.slice(o, o + n).map(({ id, label, date, permalink, titled, prompts, agent_text }) => ({ id, label, date, permalink, titled, prompts, agent_text }));
  return { posts, total: all.length, next: o + n < all.length ? o + n : null };
}

/** One post, for editing: → { ok:true, rel, abs, text, hash, id, title, body, editable:true } | { ok:false, code, say }. `committedText(rel)` →
 *  the text the checkout's last commit has for that note (null when it has none); a note that differs from it is not editable. */
export function readPost({ top, folder, id, committedText }) {
  const fail = code => ({ ok: false, code, say: EDIT_SAY[code] });
  if (!isBlygId(id)) return fail('not-found');
  const hit = postsIn({ top, folder }).find(p => p.id === id);
  if (!hit) return fail('not-found');
  const abs = path.join(top, hit.rel);
  let st, text;
  try {
    st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || fs.realpathSync(path.dirname(abs)) !== fs.realpathSync(folder)) return fail('unreadable');
    text = fs.readFileSync(abs, 'utf8');
  } catch { return fail('unreadable'); }
  const p = parseNote(text);
  if (!p.ok || p.id !== id) return fail('not-found');
  if (p.agents) return fail('agents');
  if (p.title.present && !p.title.editable) return fail('title-shape');
  if (encodedBytes(p.body) > POST_LIMITS.bodyBytes) return fail('too-long');
  if (typeof committedText === 'function') {
    let c = null; try { c = committedText(hit.rel); } catch { c = null; }
    if (c !== text) return fail('uncommitted');
  }
  return { ok: true, rel: hit.rel, abs, text, hash: sha(text), id, permalink: p.permalink, date: p.date, title: p.title, body: p.body, label: p.label };
}

// ---- THE PROMPTS OF A PUBLISHED POST (`blyg_prompts`: one of PROMPT_MODES for the whole note; absent is locked) ------------------------------
export const PROMPTS_REFUSALS = Object.freeze(['not-found', 'not-a-post', 'uncommitted', 'unreadable', 'unchanged', 'no-agent']);
export const PROMPTS_SAY = Object.freeze({
  'not-found': EDIT_SAY['not-found'], 'not-a-post': EDIT_SAY['not-a-post'], uncommitted: EDIT_SAY.uncommitted, unreadable: EDIT_SAY.unreadable,
  unchanged: to => `The prompts are already ${to === 'shown' ? 'shown' : 'hidden'}.`,
  'no-agent': 'This post has no agent passage, so there is no prompt to show.',
});
/** The words a prompts republish gives its version's changelog (a program's line, generated). */
export const promptsChangelog = to => `The prompts are now ${to === 'shown' ? 'shown' : 'hidden'}.`;
/** One post for a change of its prompts only: like readPost but a post with agent passages is the point, and its words and title are not
 *  read for editing. → { ok:true, rel, text, hash, id, prompts, agent_text, label } | { ok:false, code, say }. */
export function readPostPrompts({ top, folder, id, committedText }) {
  const fail = code => ({ ok: false, code, say: PROMPTS_SAY[code] });
  if (!isBlygId(id)) return fail('not-found');
  const hit = postsIn({ top, folder }).find(p => p.id === id);
  if (!hit) return fail('not-found');
  const abs = path.join(top, hit.rel);
  let text;
  try {
    const st = fs.lstatSync(abs);
    if (!st.isFile() || st.isSymbolicLink() || fs.realpathSync(path.dirname(abs)) !== fs.realpathSync(folder)) return fail('unreadable');
    text = fs.readFileSync(abs, 'utf8');
  } catch { return fail('unreadable'); }
  const p = parseNote(text);
  if (!p.ok || p.id !== id) return fail('not-found');
  if (typeof committedText === 'function') {
    let c = null; try { c = committedText(hit.rel); } catch { c = null; }
    if (c !== text) return fail('uncommitted');
  }
  const f = promptsFactsOf(text);
  return { ok: true, rel: hit.rel, abs, text, hash: sha(text), id, label: p.label, prompts: f.prompts, agent_text: p.agents || f.agent_text };
}
/** THE ONE REWRITE of the prompts: the note's text with its `blyg_prompts` line set to `to` (added at the end of the front matter when the
 *  note has none), every other byte kept. → { ok:true, text } | { ok:false, code:'not-a-post' } */
export function withPrompts(text, to) {
  if (!PROMPT_MODES.includes(to)) return { ok: false, code: 'not-a-post' };
  const parts = splitNote(text);
  if (!parts) return { ok: false, code: 'not-a-post' };
  const nl = parts.eol;
  let fm = parts.fm;
  const line = `blyg_prompts: ${to}`;
  if (/^blyg_prompts:/m.test(fm)) fm = fm.replace(/^blyg_prompts:[ \t]*.*?([ \t]*\r?)$/m, (_m, tail) => `${line}${tail.replace(/[ \t]+$/, '')}`);
  else {
    const at = fm.lastIndexOf(`${nl}---`);
    fm = at < 0 ? fm : `${fm.slice(0, at)}${nl}${line}${fm.slice(at)}`;
  }
  return { ok: true, text: fm + parts.body };
}

/** The fields an edit may send, checked: → { ok:true, body, title (null = leave as it is), note } | { ok:false, code, say }. */
export function checkFields({ body, title, note }, hasTitle) {
  const bad = code => ({ ok: false, code, say: BAD_FIELD_SAY[code] });
  if (typeof body !== 'string' || !body.trim()) return bad('body');
  if (encodedBytes(body) > POST_LIMITS.bodyBytes) return bad('body-big');
  if (/\0/.test(body)) return bad('body');
  let t = null;
  if (title !== undefined && title !== null) {
    if (!hasTitle) return bad('title-none');
    if (typeof title !== 'string' || /[\r\n\0]/.test(title) || !title.trim() || title.length > POST_LIMITS.titleChars) return bad('title');
    t = title.trim();
  }
  let n = '';
  if (note !== undefined && note !== null && String(note).trim()) {
    n = flat(note);
    if (typeof note !== 'string' || n.length > POST_LIMITS.noteChars || !/^[A-Za-z0-9]/.test(n) || /[<>\0]/.test(n) || /[\u0000-\u001f]/.test(n)) return bad('note');
  }
  return { ok: true, body, title: t, note: n };
}

/**
 * THE ONE REWRITE: the note's text with its body replaced and, when `title` is given and differs, its `title:` line; every other byte of
 * the front matter stays. The body is written in the file's own line ending and ends as the old body did (a final newline kept, or not).
 * → { ok:true, text } | { ok:false, code: 'title-shape' | 'not-a-post' }.
 */
export function rewriteNote(text, { body, title = null }) {
  const parts = splitNote(text);
  if (!parts) return { ok: false, code: 'not-a-post' };
  let { fm } = parts;
  if (title !== null && title !== undefined) {
    const t = titleOf(fm);
    if (!t.present || !t.editable) return { ok: false, code: 'title-shape' };
    if (t.value !== title) {
      let done = false;
      fm = fm.replace(/^title:[ \t]*.*?([ \t]*\r?)$/m, (_, tail) => { done = true; return `title: ${JSON.stringify(title)}${tail.replace(/[ \t]+$/, '')}`; });
      if (!done) return { ok: false, code: 'title-shape' };
    }
  }
  let b = String(body).replace(/\r\n/g, '\n');
  const hadFinal = /\n$/.test(parts.body);
  b = b.replace(/\n+$/, '');
  if (hadFinal || b === '') b += '\n';
  if (parts.eol === '\r\n') b = b.replace(/\n/g, '\r\n');
  return { ok: true, text: fm + b };
}
