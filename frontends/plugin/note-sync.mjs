// note-sync.mjs — a published post's NOTE FILE is the one source of truth for its text.
//
// The plugin keeps a copy of what the owner said (the thread's own messages, the composer's text) and the publisher writes a note
// from it. The owner, or an agent for them, may then change the note directly (in an editor, in a vault, by a command) and publish it
// with the site's own command. Without this file the composer would go on showing its older copy and the next publish from it would
// rebuild the note from that copy, undoing the change. Here the note is read back into what the composer edits, and the two are
// compared before anything is shown or written.
//
// Pure: no disk, no clock, no network. The companion (blyg-run.mjs) reads the file and the record and calls these.
//
// THE STATE OF A POST, named once (SYNC_STATES), decided by ONE function (decideSync) from two facts and stored nowhere (it is derived
// again at every open and every save, so no flag can go stale):
//   unknown           the post has no record of the note it was last written with, so nothing can be compared: nothing is done
//   same              the note is as it was last written or adopted from here, and the composer has no unsaved change
//   composer-changed  the note is as it was; the composer has changes not published yet (the ordinary case: nothing to do)
//   file-changed      the note was changed outside the composer; the composer has no unsaved change: the composer is brought level with
//                     the note (adopt), and nothing is lost in either direction
//   both-changed      both moved: nothing is overwritten; the owner is shown both and chooses
import { createRequire } from 'node:module';
import { splitNote, parseNote } from './hub-posts.mjs';
import { clean, titleOf, passageBlock, passageContext } from './blyg-note.mjs';

const Grammar = createRequire(import.meta.url)('./extension/tkgrammar.js');

export const SYNC_STATES = Object.freeze(['unknown', 'same', 'composer-changed', 'file-changed', 'both-changed']);

/**
 * THE ONE DECISION. `recordedSha`: the hash of the note as last written or adopted from here ('' when not recorded); `fileSha`: the
 * hash of the note now; `composerMoved`: true when the composer's text differs from what was last published or adopted, false when it
 * does not, null when that cannot be told (a record from before the texts were kept: counted as moved, never as untouched, so a
 * composer is never overwritten on a guess).
 */
export function decideSync({ recordedSha, fileSha, composerMoved }) {
  if (!recordedSha || !fileSha) return 'unknown';
  const fileChanged = fileSha !== recordedSha;
  const composer = composerMoved !== false;
  if (fileChanged && composer) return 'both-changed';
  if (fileChanged) return 'file-changed';
  return composer ? 'composer-changed' : 'same';
}

// ---- the inverse of what the publisher wrote -------------------------------------------------------------------------------
export const ADOPT_REFUSALS = Object.freeze(['not-a-note', 'agents', 'many-comments', 'quote-edited', 'no-words', 'not-round-trip']);
export const ADOPT_SAY = Object.freeze({
  'not-a-note': 'The note has no front matter, so it cannot be read back here.',
  agents: 'The post holds agent passages, so it is not read back into the comment.',
  'many-comments': 'The post is made of more than one comment, so it is not read back into them.',
  'quote-edited': 'The quoted passage in the note was changed, so the note is not read back into the comment.',
  'no-words': 'The note has no words of the owner\'s to read back.',
  'not-round-trip': 'The note holds something the comment cannot show, so it is not read back into it.',
});

// What the publisher's character references stand for (a Liquid brace, a TK mark's bracket): the owner typed the plain character.
const unwrite = text => text.replace(/&#123;/g, '{').replace(/&#125;/g, '}');

/**
 * The note read back into what the composer edits, for ONE comment: the inverse of renderShortNote for a post made of one thread with
 * one message. `thread` is the thread as it is now (its quote and passage are the ones written into the note). Returns
 *   { ok: true, text, title }  `text` is the message text (the quoted passage taken out, a `/quote` line where it stood unless it was
 *                              last, the title put back as a first `# Title` line when the note's title is not just its first words)
 *   { ok: false, code }        one of ADOPT_REFUSALS: the caller leaves the composer alone and asks the owner
 * Everything the composer does not model stays in the NOTE (front matter keys, the file's own layout): see carryFront.
 */
export function composerFromNote(noteText, { thread, page, home }) {
  const parts = splitNote(noteText);
  if (!parts) return { ok: false, code: 'not-a-note' };
  const p = parseNote(noteText);
  if (p.ok && p.agents) return { ok: false, code: 'agents' };
  if (/^blyg_generated:/m.test(parts.fm)) return { ok: false, code: 'agents' };
  let body = clean(parts.body).trim();
  let text = body;
  if (thread && clean(thread.quote).trim()) {
    const block = passageBlock(thread, passageContext(page, home)).text.trim();
    const at = block ? body.indexOf(block) : -1;
    if (at < 0) return { ok: false, code: 'quote-edited' };
    const before = body.slice(0, at).trim();
    const after = body.slice(at + block.length).trim();
    text = before && after ? `${before}\n\n${Grammar.QUOTE_WORD}\n\n${after}` : before ? before : after ? `${Grammar.QUOTE_WORD}\n\n${after}` : '';
  }
  text = unwrite(text).trim();
  // an address the owner typed bare and the publisher made clickable (and listed in `blyg_silent_links`) is typed bare again: as an
  // explicit link it would become a reference the owner never made
  for (const u of silentLinksOf(noteText)) text = text.split(`<${u}>`).join(u);
  if (!text) return { ok: false, code: 'no-words' };
  let title = '';
  if (p.ok && p.title.present && p.title.editable && p.title.value) {
    title = p.title.value;
    // a title that is only the post's first words is the site's own fallback: it is not a typed line
    if (title !== titleOf(text.replace(new RegExp(`^${Grammar.QUOTE_WORD}\\s*`), ''))) text = `# ${title}\n\n${text}`;
  }
  return { ok: true, text, title };
}

/** The addresses listed under `blyg_silent_links` in the note's front matter. */
export function silentLinksOf(noteText) {
  const g = frontGroups(noteText).find(x => x.key === 'blyg_silent_links');
  if (!g) return [];
  return g.lines.slice(1).map(l => /^\s*-\s+(.*?)\s*$/.exec(l)).filter(Boolean).map(m => {
    const v = m[1];
    if (/^".*"$/.test(v)) { try { return JSON.parse(v); } catch { return ''; } }
    return /^'.*'$/.test(v) ? v.slice(1, -1).replace(/''/g, "'") : v;
  }).filter(Boolean);
}

// ---- what the composer cannot represent, kept when the note is written again -----------------------------------------------
/** The top-level keys of a note's front matter, each with its whole block of lines (a continued value, a list, a comment line
 *  above it): [{ key, lines: [...] }], in the file's order. Lines before the first key belong to nobody and are ignored. */
export function frontGroups(noteText) {
  const parts = splitNote(noteText);
  if (!parts) return [];
  const lines = parts.fm.replace(/\r\n/g, '\n').split('\n').slice(1);
  const end = lines.findLastIndex(l => /^---[ \t]*\r?$/.test(l));
  const body = end >= 0 ? lines.slice(0, end) : lines;
  const groups = [];
  let pending = [];
  for (const line of body) {
    const m = /^([A-Za-z0-9_][A-Za-z0-9_.-]*)[ \t]*:/.exec(line);
    if (m) { groups.push({ key: m[1], lines: [...pending, line] }); pending = []; }
    else if (/^#/.test(line)) pending.push(line);
    else if (groups.length) { groups[groups.length - 1].lines.push(...pending, line); pending = []; }
  }
  return groups;
}

/** Keys the plugin writes itself on every version, so a key the new note lacks was dropped on purpose and is never carried over: its own
 *  `blyg_…` namespace, and the title (a title line the owner took out of the comment is gone from the note too). */
const isPluginKey = key => /^blyg_/.test(key) || key === 'title';

/**
 * `newText` (a note the plugin has just built from the composer) with every front matter key that `oldText` (the note on disk) has
 * and `newText` does not, put back at the end of the front matter, byte for byte (a list, a nested map, a comment above it). The
 * plugin's own `blyg_…` keys are its to write and are not carried. Nothing else of the new note changes.
 */
export function carryFront(oldText, newText) {
  const old = frontGroups(oldText);
  const parts = splitNote(newText);
  if (!old.length || !parts) return newText;
  const have = new Set(frontGroups(newText).map(g => g.key));
  const extra = old.filter(g => !have.has(g.key) && !isPluginKey(g.key));
  if (!extra.length) return newText;
  const nl = parts.eol;
  const at = parts.fm.lastIndexOf(`${nl}---`);
  if (at < 0) return newText;
  const add = extra.flatMap(g => g.lines).map(l => l.replace(/\r$/, '')).join(nl);
  return `${parts.fm.slice(0, at)}${nl}${add}${parts.fm.slice(at)}${parts.body}`;
}
