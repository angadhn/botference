// library-space.mjs — "free up space" for a saved book or paper that is on the Not reading shelf.
//
// WHAT IT DOES. TRIMS a document: the heavy parts that can be made again by opening the document in the extension are MOVED (renamed, never
// deleted) into a trash folder inside the plugin data dir, with a manifest of what moved; the document's holding (store.mjs HOLDINGS) becomes
// `trimmed`. RESTORES it: moves them back, checks them against the manifest, holding `full`. PURGES old trash only when the owner asks.
//
// WHAT MOVES (UNITS, one list): snapshots/<key>.html and its .sig (the saved text), snapshots/<key>-p<N>.png|jpg (a paper's page pictures),
// snapshots/<key>-figs/ (a book's figures), snapshots/<key>-src/ (a paper's LaTeX). Nothing else.
//
// WHAT NEVER MOVES OR CHANGES: the page record (pages/<key>.json: every thread and message, every quote, prefix, suffix and anchor, the title, author,
// ids, file name), the index row's recency, the shelf, the reading place, the bookmarks, the site's notes draft. store.deletePage is never called and
// no record is written here at all. A trim and a restore leave pages/<key>.json byte for byte as it was.
//
// WHERE THE TRASH IS. <data dir>/trash/<key>/<timestamp>/ (0700): files/<unit name>... and manifest.json {key, at, files: [{name, kind, bytes, sha256?}], bytes}.
//
// SAFETY. Only a document on the `not-reading` shelf is trimmed. The order is: collect the list, rename each unit into the trash entry, write the
// manifest, set the holding; any error puts every renamed unit back (in reverse) and leaves the holding `full`. A restore is the same in the other
// direction and refuses when a unit's place is already taken (the document was opened again: its text is back and there is nothing to restore).
// PURGE deletes only trash entries older than RETENTION_DAYS, only when called, never by a timer or on startup; `dry` lists them and their bytes.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const RETENTION_DAYS = 30;
export const KEY_RE = /^[0-9a-f]{40}$/;
const STAMP_RE = /^\d{8}T\d{6}Z(?:-\d+)?$/;

/** How many bytes a file or a folder holds (a folder: everything under it). */
function sizeOf(p) {
  let st;
  try { st = fs.lstatSync(p); } catch { return 0; }
  if (!st.isDirectory()) return st.size;
  let t = 0;
  for (const n of fs.readdirSync(p)) t += sizeOf(path.join(p, n));
  return t;
}
function hashOf(p) {
  const st = fs.lstatSync(p);
  const h = crypto.createHash('sha256');
  if (!st.isDirectory()) { h.update(fs.readFileSync(p)); return h.digest('hex'); }
  for (const n of fs.readdirSync(p).sort()) h.update(`${n}\n${hashOf(path.join(p, n))}\n`);
  return h.digest('hex');
}
const stampOf = d => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const parseStamp = s => { const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/.exec(s); return m ? Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`) : NaN; };

/**
 * deps: { store, dir (the plugin data dir), shelfOf(key) → 'reading'|'not-reading', kindOk(key) → bool, now(), rename (fs.renameSync, replaceable in tests) }.
 */
export function createLibrarySpace({ store, dir = store.DIR, shelfOf, kindOk = () => true, now = () => new Date(), rename = fs.renameSync }) {
  const trashRoot = path.join(dir, 'trash');
  const snaps = path.dirname(store.snapshotFile('0'.repeat(40)));

  /** The units this document has now: [{ name (relative to snapshots/), path, dir (bool), bytes }]. */
  function unitsOf(key) {
    let names = [];
    try { names = fs.readdirSync(snaps); } catch { return []; }
    const k = key;
    const out = [];
    for (const n of names) {
      if (n === `${k}.html` || n === `${k}.sig` || n === `${k}-figs` || n === `${k}-src` || new RegExp(`^${k}-p\\d+\\.(?:png|jpg)$`).test(n)) {
        const p = path.join(snaps, n);
        let st; try { st = fs.lstatSync(p); } catch { continue; }
        if (st.isSymbolicLink()) continue;   // never follow a link out of the folder
        out.push({ name: n, path: p, dir: st.isDirectory(), bytes: sizeOf(p) });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  const checkKey = key => (KEY_RE.test(String(key)) ? '' : 'that is not a document key');
  function refusal(key, { needFull = false } = {}) {
    const bad = checkKey(key);
    if (bad) return { code: 'bad-key', say: bad };
    if (!kindOk(key)) return { code: 'unknown', say: 'That book or paper is not in your library.' };
    if (shelfOf(key) !== 'not-reading') return { code: 'not-on-shelf', say: 'Only a book or paper on the Not reading shelf can be freed up. Move it there first.' };
    if (needFull && store.holdingOf(key) !== 'full') return { code: 'already-trimmed', say: 'Its text and pictures are already off this machine.' };
    return null;
  }

  /** Read-only: what a trim would move and how many bytes it frees. */
  function plan(key) {
    const bad = refusal(key);
    if (bad) return bad;
    const units = unitsOf(key);
    return { ok: true, holding: store.holdingOf(key), bytes: units.reduce((t, u) => t + u.bytes, 0), units: units.map(u => ({ name: u.name, bytes: u.bytes, kind: u.dir ? 'folder' : 'file' })), retention_days: RETENTION_DAYS };
  }
  /** What a list row needs: the bytes a trim would free, for many documents with one look at the folder. */
  function freeableFor(keys) {
    let names = [];
    try { names = fs.readdirSync(snaps); } catch { return {}; }
    const out = {};
    for (const key of keys) {
      if (!KEY_RE.test(key)) continue;
      let total = 0;
      for (const n of names) if (n === `${key}.html` || n === `${key}.sig` || n === `${key}-figs` || n === `${key}-src` || (n.startsWith(`${key}-p`) && /-p\d+\.(?:png|jpg)$/.test(n))) total += sizeOf(path.join(snaps, n));
      out[key] = total;
    }
    return out;
  }

  const entriesOf = key => {
    const d = path.join(trashRoot, key);
    let names = []; try { names = fs.readdirSync(d); } catch { return []; }
    return names.filter(n => STAMP_RE.test(n)).sort().map(n => ({ key, stamp: n, dir: path.join(d, n), at: parseStamp(n) }));
  };
  const readManifest = e => { try { return JSON.parse(fs.readFileSync(path.join(e.dir, 'manifest.json'), 'utf8')); } catch { return null; } };

  /** Trim. Never deletes: every unit is renamed into the trash entry; on any failure everything is renamed back and the holding stays `full`. */
  function trim(key) {
    const bad = refusal(key, { needFull: true });
    if (bad) return bad;
    const units = unitsOf(key);
    if (!units.length) return { code: 'nothing', say: 'There is nothing saved for this document to free.' };
    let stamp = stampOf(now()), n = 0;
    while (fs.existsSync(path.join(trashRoot, key, stamp))) stamp = `${stampOf(now())}-${++n}`;
    const entry = path.join(trashRoot, key, stamp);
    const filesDir = path.join(entry, 'files');
    const moved = [];
    const undo = () => {
      for (const m of moved.reverse()) { try { rename(m.to, m.from); } catch { /* reported below */ } }
      try { fs.rmSync(entry, { recursive: true, force: true }); } catch { /* empty folders are harmless */ }
      try { fs.rmdirSync(path.join(trashRoot, key)); } catch { /* not empty or gone */ }
    };
    try {
      fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(entry, 0o700); fs.chmodSync(path.join(trashRoot, key), 0o700); fs.chmodSync(trashRoot, 0o700);
      const files = units.map(u => ({ name: u.name, kind: u.dir ? 'folder' : 'file', bytes: u.bytes, sha256: hashOf(u.path) }));
      for (const u of units) { const to = path.join(filesDir, u.name); rename(u.path, to); moved.push({ from: u.path, to }); }
      const manifest = { key, at: now().toISOString(), files, bytes: files.reduce((t, f) => t + f.bytes, 0) };
      const mf = path.join(entry, 'manifest.json');
      fs.writeFileSync(`${mf}.tmp`, JSON.stringify(manifest, null, 1), { mode: 0o600 });
      fs.renameSync(`${mf}.tmp`, mf);
      const set = store.setHolding(key, 'trimmed');
      if (!set.ok) throw new Error(set.reason);
      return { ok: true, bytes: manifest.bytes, moved: files.length, trash: path.relative(dir, entry), retention_days: RETENTION_DAYS };
    } catch (e) {
      undo();
      return { code: 'failed', say: `Nothing was removed: ${String((e && e.message) || e).slice(0, 120)}. Your text and pictures are as they were.` };
    }
  }

  /** Restore the newest trash entry for the document: move back, check, holding `full`. */
  function restore(key) {
    const bad = checkKey(key) || null;
    if (bad) return { code: 'bad-key', say: bad };
    if (!kindOk(key)) return { code: 'unknown', say: 'That book or paper is not in your library.' };
    if (store.holdingOf(key) !== 'trimmed') return { code: 'not-trimmed', say: 'Its text and pictures are already on this machine.' };
    const entry = entriesOf(key).pop();
    const man = entry && readManifest(entry);
    if (!entry || !man || !Array.isArray(man.files)) return { code: 'no-trash', say: 'The removed files are no longer in the trash. Open it again on your computer to bring the text back.' };
    for (const f of man.files) {
      if (!/^[0-9a-f]{40}(?:\.html|\.sig|-figs|-src|-p\d+\.(?:png|jpg))$/.test(f.name) || !f.name.startsWith(key)) return { code: 'bad-manifest', say: 'The trash record is not one this program wrote; nothing was restored.' };
      if (!fs.existsSync(path.join(entry.dir, 'files', f.name))) return { code: 'missing', say: 'Part of what was removed is no longer in the trash; nothing was restored.' };
      if (fs.existsSync(path.join(snaps, f.name))) return { code: 'in-the-way', say: 'Some of its text or pictures are already back on this machine (it was opened again), so nothing was restored over them.' };
    }
    const back = [];
    try {
      for (const f of man.files) { const from = path.join(entry.dir, 'files', f.name), to = path.join(snaps, f.name); rename(from, to); back.push({ from, to }); }
      for (const f of man.files) {
        const p = path.join(snaps, f.name);
        if (sizeOf(p) !== f.bytes || (f.sha256 && hashOf(p) !== f.sha256)) throw new Error(`${f.name} is not what was removed`);
      }
      const set = store.setHolding(key, 'full');
      if (!set.ok) throw new Error(set.reason);
    } catch (e) {
      for (const m of back.reverse()) { try { rename(m.to, m.from); } catch { /* left in place */ } }
      return { code: 'failed', say: `Nothing was restored: ${String((e && e.message) || e).slice(0, 120)}.` };
    }
    try { fs.rmSync(entry.dir, { recursive: true, force: true }); fs.rmdirSync(path.join(trashRoot, key)); } catch { /* the entry only holds its manifest now */ }
    return { ok: true, bytes: man.bytes, restored: man.files.length };
  }

  /** Every trash entry: { key, stamp, at (ms), bytes, files, title?, old (older than the retention) }. */
  function trashList({ days = RETENTION_DAYS } = {}) {
    let keys = []; try { keys = fs.readdirSync(trashRoot); } catch { return []; }
    const out = [];
    for (const key of keys.filter(k => KEY_RE.test(k))) {
      for (const e of entriesOf(key)) {
        const man = readManifest(e);
        out.push({ key, stamp: e.stamp, at: e.at, bytes: man ? Number(man.bytes) || 0 : sizeOf(e.dir), files: man && man.files ? man.files.length : 0, old: now().getTime() - e.at > days * 86_400_000 });
      }
    }
    return out.sort((a, b) => a.at - b.at);
  }
  /** Delete the trash older than `days` (default RETENTION_DAYS, never less than 1), only what the call asks for: `dry` lists and deletes nothing. */
  function purge({ days = RETENTION_DAYS, dry = true } = {}) {
    const d = Math.max(1, Math.floor(Number(days) || RETENTION_DAYS));
    const old = trashList({ days: d }).filter(e => e.old);
    if (dry) return { ok: true, dry: true, entries: old, bytes: old.reduce((t, e) => t + e.bytes, 0) };
    let freed = 0, gone = 0;
    const root = fs.existsSync(trashRoot) ? fs.realpathSync(trashRoot) : '';
    for (const e of old) {
      const p = path.join(trashRoot, e.key, e.stamp);
      let real; try { real = fs.realpathSync(p); } catch { continue; }
      if (!root || !real.startsWith(root + path.sep)) continue;   // never outside the trash
      fs.rmSync(real, { recursive: true, force: true }); freed += e.bytes; gone += 1;
      try { fs.rmdirSync(path.join(trashRoot, e.key)); } catch { /* still holds newer entries */ }
    }
    return { ok: true, dry: false, removed: gone, bytes: freed };
  }
  return { plan, freeableFor, trim, restore, trashList, purge, trashRoot };
}
