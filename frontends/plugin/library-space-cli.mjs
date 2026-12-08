#!/usr/bin/env node
// library-space-cli.mjs — try "free up space" safely, on a COPY of the data folder.
//
//   node library-space-cli.mjs --dir <copy of .botference/plugin> holding --dry <key|url|title words>   what would move, and the bytes (changes nothing)
//   node library-space-cli.mjs --dir <dir> holding <key|…>                                              the same: it only ever lists
//   node library-space-cli.mjs --dir <dir> trim <key|…>                                                 trims
//   node library-space-cli.mjs --dir <dir> restore <key|…>                                              moves it back and checks it
//   node library-space-cli.mjs --dir <dir> trash                                                        lists the trash and its bytes
//   node library-space-cli.mjs --dir <dir> purge [--dry] [--days N]                                     deletes trash older than N days (30); --dry only lists
//
// `--dir` is REQUIRED: there is no default folder, so nothing here can touch the live data by accident. Only a document on the Not reading shelf
// is trimmed. Nothing is ever deleted by trim or restore; only `purge` (without --dry) deletes, and only trash older than the days given.
import path from 'node:path';
import fs from 'node:fs';

const mb = n => `${(n / 1048576).toFixed(n >= 10 * 1048576 ? 0 : 1)} MB`;
export async function main(argv, out = console.log) {
  const a = argv.slice();
  const take = flag => { const i = a.indexOf(flag); if (i < 0) return undefined; const v = a[i + 1]; a.splice(i, 2); return v; };
  const dry = (() => { const i = a.indexOf('--dry'); if (i < 0) return false; a.splice(i, 1); return true; })();
  const dirArg = take('--dir'), daysArg = take('--days');
  if (!dirArg) { out('--dir <folder> is required (a COPY of .botference/plugin). There is no default, on purpose.'); return 2; }
  const dir = path.resolve(dirArg);
  if (!fs.existsSync(path.join(dir, 'index.json'))) { out(`${dir} has no index.json: it is not a plugin data folder.`); return 2; }
  process.env.BOTFERENCE_PLUGIN_DIR = dir;
  const store = await import('./store.mjs');
  const { createLibrary } = await import('./hub-library.mjs');
  const { createLibrarySpace } = await import('./library-space.mjs');
  const lib = createLibrary({ store });
  const space = createLibrarySpace({ store, shelfOf: k => lib.shelfOf(k), kindOk: k => lib.has(k) });
  const [cmd, ...rest] = a;
  const keyOf = what => {
    if (/^[0-9a-f]{40}$/.test(what || '')) return what;
    if (/^[a-z-]+:\/\//.test(what || '') || /^https?:/.test(what || '')) return store.pageKey(what);
    const words = String(what || '').toLowerCase();
    const hits = Object.entries(store.readIndex()).filter(([, v]) => words && String(v.title || '').toLowerCase().includes(words));
    return hits.length === 1 ? hits[0][0] : '';
  };
  const show = (key, r) => {
    out(`data folder: ${dir}`);
    out(`document: ${store.readIndex()[key] ? store.readIndex()[key].title : key}  (${key})  shelf: ${lib.shelfOf(key)}  holding: ${store.holdingOf(key)}`);
    if (r.say) { out(`refused: ${r.say}`); return; }
    for (const u of r.units) out(`  would move  ${u.name}  ${u.kind}  ${mb(u.bytes)}`);
    out(`  total ${mb(r.bytes)}. KEPT: the record with every comment, title, ids, shelf, place, bookmarks, and your notes.`);
  };
  if (cmd === 'holding' || cmd === 'trim' || cmd === 'restore') {
    const key = keyOf(rest[0]);
    if (!key) { out('name one document: its 40-character key, its address, or words of its title that match exactly one.'); return 2; }
    if (cmd === 'holding' || cmd === 'trim') {
      const p = space.plan(key);
      if (cmd === 'holding') { show(key, p); return p.code ? 1 : 0; }   // read only, with or without --dry
      if (cmd === 'trim' && p.code) { show(key, p); return 1; }
      const r = space.trim(key);
      out(r.ok ? `trimmed: ${r.moved} items, ${mb(r.bytes)} moved to ${path.join(dir, r.trash)}. Undo with: restore ${key}` : `refused: ${r.say}`);
      return r.ok ? 0 : 1;
    }
    const r = space.restore(key);
    out(r.ok ? `restored: ${r.restored} items, ${mb(r.bytes)}, holding full` : `refused: ${r.say}`);
    return r.ok ? 0 : 1;
  }
  if (cmd === 'trash') {
    const list = space.trashList();
    for (const e of list) out(`  ${e.key}  ${e.stamp}  ${mb(e.bytes)}  ${e.old ? 'OLD (purge would delete)' : 'kept'}`);
    out(list.length ? `${list.length} entries, ${mb(list.reduce((t, e) => t + e.bytes, 0))}` : 'the trash is empty');
    return 0;
  }
  if (cmd === 'purge') {
    const days = daysArg === undefined ? undefined : Number(daysArg);
    const r = space.purge({ days, dry });
    for (const e of r.entries || []) out(`  ${dry ? 'would delete' : 'deleting'}  ${e.key}  ${e.stamp}  ${mb(e.bytes)}`);
    out(dry ? `${(r.entries || []).length} entries, ${mb(r.bytes)} older than ${days || 30} days would be deleted` : `deleted ${r.removed} entries, ${mb(r.bytes)}`);
    return 0;
  }
  out('usage: --dir <copy> holding [--dry] <doc> | trim <doc> | restore <doc> | trash | purge [--dry] [--days N]');
  return 2;
}
if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2)).then(c => process.exit(c));
