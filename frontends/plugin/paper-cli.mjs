#!/usr/bin/env node
// paper-cli.mjs — owner-run housekeeping for saved papers (PDF records). Nothing here runs by itself.
//   node paper-cli.mjs backfill [--dry]   for every PDF record: set the text layer (text|scanned|mixed) from its saved text,
//                                          record the arXiv id (file name, address, page-1 stamp) and DOI, and mark a paper with an
//                                          arXiv id `wanted` for its source. Fetches nothing.
//   node paper-cli.mjs fetch [<key>]      fetch the source of every `wanted` paper (or one), one at a time with the usual gap,
//                                          through the same guarded path the companion uses (paper-source.mjs)
//   node paper-cli.mjs retry              put every `failed` source back to `wanted` (an `unavailable` one is never asked again)
//   node paper-cli.mjs status             how many papers are in each text layer and source state
// BOTFERENCE_PROJECT_ROOT decides which library (the same as the companion's). Exit 0 ok, 2 usage.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as store from './store.mjs';
import { notePaperSaved, createSourceQueue, SOURCE_GAP_MS } from './paper-source.mjs';

const papers = () => Object.entries(store.readIndex()).filter(([, r]) => r && r.kind === 'pdf' && r.url);

export async function main(argv, { say = s => process.stdout.write(`${s}\n`), queue, gapMs = SOURCE_GAP_MS } = {}) {
  const [cmd, ...rest] = argv;
  if (cmd === 'backfill') {
    const dry = rest.includes('--dry');
    let n = 0, wanted = 0;
    for (const [key, row] of papers()) {
      n++;
      if (dry) { say(`${key}  ${row.title}`); continue; }
      const r = notePaperSaved(row.url);          // html null: judge the saved snapshot
      if (r && r.source === 'wanted') wanted++;
      say(`${key}  ${r ? `${r.text_layer || 'no text yet'}${r.arxiv_id ? `  arXiv ${r.arxiv_id}  source ${r.source}` : ''}` : 'skipped'}  ${row.title}`);
    }
    say(`${n} paper${n === 1 ? '' : 's'}${dry ? ' (dry run: nothing changed)' : `; ${wanted} wanted a source`}.`);
    return 0;
  }
  if (cmd === 'fetch') {
    const q = queue || createSourceQueue({ gapMs });
    const only = rest[0];
    const todo = papers().filter(([k, r]) => (!only || k === only) && store.sourceStateOf(store.readPage(r.url)) === 'wanted');
    say(`${todo.length} source${todo.length === 1 ? '' : 's'} to fetch, one every ${Math.round(gapMs / 1000)} s.`);
    for (const [key, row] of todo) {
      await q.enqueue(row.url);
      const p = store.readPage(row.url);
      say(`${key}  arXiv ${p.arxiv_id}  ${store.sourceStateOf(p)}${p.source_note ? ` (${p.source_note})` : ''}`);
    }
    return 0;
  }
  if (cmd === 'retry') {
    let n = 0;
    for (const [, row] of papers()) if (store.sourceStateOf(store.readPage(row.url)) === 'failed' && store.setSourceState(row.url, 'wanted').ok) n++;
    say(`${n} failed source${n === 1 ? '' : 's'} put back to wanted.`);
    return 0;
  }
  if (cmd === 'status') {
    const tally = {};
    for (const [, row] of papers()) {
      const p = store.readPage(row.url);
      const k = `${p.text_layer || 'unclassified'} / source ${store.sourceStateOf(p)}`;
      tally[k] = (tally[k] || 0) + 1;
    }
    for (const [k, v] of Object.entries(tally).sort()) say(`${String(v).padStart(4)}  ${k}`);
    return 0;
  }
  say('Usage: node paper-cli.mjs backfill [--dry] | fetch [<key>] | retry | status');
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2)).then(c => process.exit(c));
