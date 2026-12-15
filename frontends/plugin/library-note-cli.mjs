#!/usr/bin/env node
// library-note-cli.mjs — `botference library-note`: find a book in the owner's Library and leave notes on it. For an agent the owner has sent a photograph or
// scan of a book page to: the agent reads what the owner pointed at and runs `add`. What it does: library-note.mjs, run INSIDE the Discuss companion on this computer (the only writer); this command only asks it.
//
//   botference library-note find <words>                       books and papers whose title or author match (put-away items left out)
//   botference library-note add --book <key|exact title> [--quote <passage>] [--note <owner's words>] [--page <n>] [--chapter <text>]
//   botference library-note add-book --title <t> [--author <a>] [--year <y>] [--isbn <i>]     a book held on paper only (no text)
//   botference library-note list --book <key|exact title>      the book's notes in reading order
//   add --json to any of them for one JSON object on stdout.
//   --from <file.json | ->  take the values from a JSON object in a file (or standard input) instead of the command line: the way for an agent, because text read
//   off a page then never passes through a shell (a `$(...)`, a backtick or a `$5` in it is only text). The options stay for a person typing.
// Exit 0: done (a passage that could not be placed is still saved: the answer says so); 1: refused, nothing written; 2: usage.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const VALUE_FLAGS = ['book', 'quote', 'note', 'page', 'chapter', 'title', 'author', 'year', 'isbn', 'from', 'companion'];
// What each command takes from a --from file (a JSON object: the same names as the options; `find` takes `words`).
const FROM_KEYS = { find: ['words'], add: ['book', 'quote', 'note', 'page', 'chapter'], 'add-book': ['title', 'author', 'year', 'isbn'], list: ['book'] };
const FROM_MAX = 200_000;
const USAGE = 'Usage: node library-note-cli.mjs (any of these with --from <file.json|->)  find <words> | add --book <key|title> [--quote <passage>] [--note <text>] [--page <n>] [--chapter <text>] | add-book --title <t> [--author <a>] [--year <y>] [--isbn <i>] | list --book <key|title>   (add --json for JSON)';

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
  // a usage error is JSON too when --json was asked (read from argv itself: parseArgs may be the one that failed)
  const bad = m => { say(argv.includes('--json') ? JSON.stringify({ ok: false, code: 'usage', say: m }) : `${m}\n${USAGE}`); return 2; };
  if (p.error) return bad(p.error);
  const { cmd, flags, rest } = p;
  if (!['find', 'add', 'add-book', 'list'].includes(cmd)) return bad('Say what to do.');
  if (flags.from !== undefined) {
    const got = readFrom(cmd, flags.from);
    if (got.error) return bad(got.error);
    for (const [k, v] of Object.entries(got.values)) {
      if (k === 'words') { if (rest.length) return bad('words were given twice'); rest.push(v); continue; }
      if (Object.hasOwn(flags, k)) return bad(`${k} was given twice (in --from and as --${k})`);
      flags[k] = v;
    }
    delete flags.from;
  }
  if (cmd !== 'find' && rest.length) return bad('Unexpected extra words: put values after their --option.');
  let base = null;
  if (!note) { base = companionBase(flags.companion); if (!base) return bad('--companion must be a local address such as http://127.0.0.1:4189.'); }
  const lib = note || remoteNote(base);
  // every --json answer names the folder the companion wrote to (as the companion reports it)
  const out = (obj, lines, code = 0) => { if (flags.json) say(JSON.stringify(lib.store ? { ...obj, store: lib.store } : obj)); else for (const l of lines) say(l); return code; };
  try { return await run(); } catch (e) {
    if (!e || !['not-running', 'no-answer', 'refused', 'not-companion'].includes(e.code)) throw e;
    return out({ ok: false, code: e.code, say: e.message }, [e.message], 1);
  }
  async function run() {
  const cands = c => (c || []).map(b => `  ${b.key}  ${b.title}${b.author ? ` — ${b.author}` : ''}  (${b.kind}, text: ${b.held})`);
  if (cmd === 'find') {
    if (!rest.length) return bad('find needs some words of the title or author.');
    const books = await lib.find(rest.join(' '));
    return out({ ok: true, books }, books.length ? books.map(b => `${b.key}  ${b.title}${b.author ? ` — ${b.author}` : ''}  (${b.kind}, text: ${b.held})`) : ['No book or paper in your Library matches (put-away items are left out).']);
  }
  if (cmd === 'add-book') {
    if (!flags.title) return bad('add-book needs --title.');
    const r = await lib.addBook({ title: flags.title, author: flags.author, year: flags.year, isbn: flags.isbn });
    return out(r, [r.ok ? `${r.key}  ${r.say}` : `Refused: ${r.say}`], r.ok ? 0 : 1);
  }
  if (!flags.book) return bad(`${cmd} needs --book.`);
  if (cmd === 'list') {
    const r = await lib.list(flags.book);
    if (!r.ok) return out(r, [`Refused: ${r.say}`, ...cands(r.candidates)], 1);
    const lines = [`${r.book.title}${r.book.author ? ` — ${r.book.author}` : ''}  (text: ${r.book.held})`];
    for (const n of r.notes) lines.push(`  ${n.where || '(no place)'}  ${n.quote ? `"${n.quote.slice(0, 80)}"` : ''}${n.note ? `  note: ${n.note.slice(0, 120)}` : ''}${n.address ? `  ${n.address}` : ''}`.replace(/\s+$/, ''));
    if (!r.notes.length) lines.push('  (no notes yet)');
    return out(r, lines);
  }
  const r = await lib.add({ book: flags.book, quote: flags.quote, note: flags.note, page: flags.page, chapter: flags.chapter });
  if (!r.ok) return out(r, [`Refused: ${r.say}`, ...cands(r.candidates)], 1);
  return out(r, [r.say, ...(r.address ? [`Open: ${r.address}`] : [])]);
  }
}

/** The values of a --from file or stdin ('-'): → { values } | { error }. A JSON object of the command's own names, with text or whole numbers only. */
function readFrom(cmd, where) {
  let raw;
  try { raw = where === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(where, 'utf8'); } catch (e) { return { error: `--from: cannot read ${where === '-' ? 'standard input' : 'that file'}` }; }
  if (raw.length > FROM_MAX) return { error: '--from: too large' };
  let obj;
  try { obj = JSON.parse(raw.replace(/^\uFEFF/, '')); } catch { return { error: '--from: not JSON' }; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { error: '--from: a JSON object is needed' };
  const values = {};
  for (const [k, v] of Object.entries(obj)) {
    if (!FROM_KEYS[cmd].includes(k)) return { error: `--from: ${cmd} does not take "${k.slice(0, 20)}"` };
    if (typeof v === 'number' && Number.isFinite(v)) values[k] = String(v);
    else if (typeof v === 'string') values[k] = v;
    else return { error: `--from: "${k}" must be text` };
  }
  return { values };
}

// THE COMPANION IS THE ONLY WRITER. This command is a client of the Discuss companion running on this computer (POST /library-note, server.mjs): it never opens a store
// file and reads no BOTFERENCE_* variable, so a note can only go into the store the owner is looking at. The companion's address is the one every local tool here uses:
// http://127.0.0.1:4189 (the port the launch agent and the extension expect); --companion <http://127.0.0.1:port> names another local one (a second companion on
// its own port). Nothing else chooses it, and only 127.0.0.1 or localhost is accepted (the companion listens on 127.0.0.1 only: ::1 would never reach it).
const DEFAULT_COMPANION = 'http://127.0.0.1:4189';
const NOT_RUNNING = 'The Discuss companion on this computer is not running: nothing was written. Tell the owner to start it; do not write the note another way.';
const notRunning = () => Object.assign(new Error(NOT_RUNNING), { code: 'not-running' });
export function companionBase(given) {
  const u = String(given === undefined ? DEFAULT_COMPANION : given).trim().replace(/\/+$/, '');
  return /^http:\/\/(127\.0\.0\.1|localhost):\d{1,5}$/.test(u) ? u : null;
}
/** The note object `main` uses, whose every call is a request to the companion. `.store` is the folder the companion last said it writes to. */
export function remoteNote(base, fetcher = globalThis.fetch) {
  const lib = { store: '' };
  const ask = async body => {
    const NOT_IT = Object.assign(new Error('The service at that address is not the Discuss companion (it did not answer as the companion does): nothing was written.'), { code: 'not-companion' });
    let res;
    // redirect: 'error' so the note is never sent on to some other address
    try { res = await fetcher(`${base}/library-note`, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) }); } catch (e) {
      if ((e && e.cause && e.cause.code === 'ECONNREFUSED') || (e && e.code === 'ECONNREFUSED')) throw notRunning();
      if (e && /redirect/i.test(`${e.message} ${e.cause && e.cause.message}`)) throw NOT_IT;
      throw Object.assign(new Error('The companion did not answer: check with `list` whether the note was kept before trying again.'), { code: 'no-answer' });
    }
    let j = null;
    try { j = await res.json(); } catch { /* not JSON */ }
    if (!j || typeof j !== 'object') throw NOT_IT;
    // only the companion's own answer to a good request names its store; anything else on that port is not the companion
    if (!res.ok) throw Object.assign(new Error(`The service at that address refused the request (${res.status}${typeof j.error === 'string' ? `: ${j.error.slice(0, 120)}` : ''}): nothing was written. If the Discuss companion is running there, it only accepts this from this computer.`), { code: 'refused' });
    if (typeof j.store !== 'string' || !j.store) throw NOT_IT;
    lib.store = j.store;
    return j;
  };
  lib.find = async words => (await ask({ op: 'find', words })).books || [];
  lib.add = v => ask({ op: 'add', ...v });
  lib.addBook = v => ask({ op: 'add-book', ...v });
  lib.list = book => ask({ op: 'list', book });
  return lib;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then(c => process.exit(c), e => { process.stderr.write(`${String((e && e.message) || e)}\n`); process.exit(1); });
