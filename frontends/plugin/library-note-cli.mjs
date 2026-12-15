#!/usr/bin/env node
// library-note-cli.mjs — `botference library-note`: find a book in the owner's Library and leave notes on it. For an agent the owner has sent a photograph or
// scan of a book page to: the agent reads what the owner pointed at and runs `add`. What it does and how it writes the store: library-note.mjs.
//
//   botference library-note find <words>                       books and papers whose title or author match (put-away items left out)
//   botference library-note add --book <key|exact title> [--quote <passage>] [--note <owner's words>] [--page <n>] [--chapter <text>]
//   botference library-note add-book --title <t> [--author <a>] [--year <y>] [--isbn <i>]     a book held on paper only (no text)
//   botference library-note list --book <key|exact title>      the book's notes in reading order
//   add --json to any of them for one JSON object on stdout.
// Exit 0: done (a passage that could not be placed is still saved: the answer says so); 1: refused, nothing written; 2: usage.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALUE_FLAGS = ['book', 'quote', 'note', 'page', 'chapter', 'title', 'author', 'year', 'isbn'];
const USAGE = 'Usage: node library-note-cli.mjs find <words> | add --book <key|title> [--quote <passage>] [--note <text>] [--page <n>] [--chapter <text>] | add-book --title <t> [--author <a>] [--year <y>] [--isbn <i>] | list --book <key|title>   (add --json for JSON)';

/** → { cmd, flags, rest } | { error }. A flag's value is the next argument, whatever it starts with; `--json` takes none. */
export function parseArgs(argv) {
  const [cmd, ...a] = argv;
  const flags = {}, rest = [];
  for (let i = 0; i < a.length; i++) {
    const t = a[i];
    if (t === '--json') { flags.json = true; continue; }
    const m = /^--([a-z]+)$/.exec(t);
    if (m && VALUE_FLAGS.includes(m[1])) {
      if (i + 1 >= a.length) return { error: `--${m[1]} needs a value` };
      if (Object.hasOwn(flags, m[1])) return { error: `--${m[1]} was given twice` };
      flags[m[1]] = a[++i];
    } else if (t.startsWith('--')) return { error: `unknown option ${t.slice(0, 20)}` };
    else rest.push(t);
  }
  return { cmd, flags, rest };
}

export async function main(argv, { note = null, say = s => process.stdout.write(`${s}\n`) } = {}) {
  const p = parseArgs(argv);
  const bad = m => { say(`${m}\n${USAGE}`); return 2; };
  if (p.error) return bad(p.error);
  const { cmd, flags, rest } = p;
  if (!['find', 'add', 'add-book', 'list'].includes(cmd)) return bad('Say what to do.');
  if (cmd !== 'find' && rest.length) return bad('Unexpected extra words: put values after their --option.');
  const lib = note || await build();
  const out = (obj, lines, code = 0) => { if (flags.json) say(JSON.stringify(obj)); else for (const l of lines) say(l); return code; };
  const cands = c => (c || []).map(b => `  ${b.key}  ${b.title}${b.author ? ` — ${b.author}` : ''}  (${b.kind}, text: ${b.held})`);
  if (cmd === 'find') {
    if (!rest.length) return bad('find needs some words of the title or author.');
    const books = lib.find(rest.join(' '));
    return out({ ok: true, books }, books.length ? books.map(b => `${b.key}  ${b.title}${b.author ? ` — ${b.author}` : ''}  (${b.kind}, text: ${b.held})`) : ['No book or paper in your Library matches (put-away items are left out).']);
  }
  if (cmd === 'add-book') {
    if (!flags.title) return bad('add-book needs --title.');
    const r = lib.addBook({ title: flags.title, author: flags.author, year: flags.year, isbn: flags.isbn });
    return out(r, [r.ok ? `${r.key}  ${r.say}` : `Refused: ${r.say}`], r.ok ? 0 : 1);
  }
  if (!flags.book) return bad(`${cmd} needs --book.`);
  if (cmd === 'list') {
    const r = lib.list(flags.book);
    if (!r.ok) return out(r, [`Refused: ${r.say}`, ...cands(r.candidates)], 1);
    const lines = [`${r.book.title}${r.book.author ? ` — ${r.book.author}` : ''}  (text: ${r.book.held})`];
    for (const n of r.notes) lines.push(`  ${n.where || '(no place)'}  ${n.quote ? `"${n.quote.slice(0, 80)}"` : ''}${n.note ? `  note: ${n.note.slice(0, 120)}` : ''}${n.address ? `  ${n.address}` : ''}`.replace(/\s+$/, ''));
    if (!r.notes.length) lines.push('  (no notes yet)');
    return out(r, lines);
  }
  const r = lib.add({ book: flags.book, quote: flags.quote, note: flags.note, page: flags.page, chapter: flags.chapter });
  if (!r.ok) return out(r, [`Refused: ${r.say}`, ...cands(r.candidates)], 1);
  return out(r, [r.say, ...(r.address ? [`Open: ${r.address}`] : [])]);
}

// the real store, library and Hub address (nothing is read at import: the tests give `note` of their own)
async function build() {
  const store = await import('./store.mjs');
  const { createLibrary } = await import('./hub-library.mjs');
  const { createLibraryNote } = await import('./library-note.mjs');
  const { readLinkKey } = await import('./hub-link.mjs');
  const { secretsDir } = await import('../shared/secrets.mjs');
  const library = createLibrary({ store });
  return createLibraryNote({ store, library, author: () => String(store.readConfig().author || ''),
    hubOrigin: () => { try { const k = readLinkKey(secretsDir()); return k.gate === 'on' ? String(k.key.hub_origin || '') : ''; } catch { return ''; } } });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then(c => process.exit(c), e => { process.stderr.write(`${String((e && e.message) || e)}\n`); process.exit(1); });
