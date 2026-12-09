// library-notes-backfill.test.mjs — entries added before `block` was kept: the one-time, idempotent backfill (library-notes.mjs backfillBlocks) and the rewrite that
// then works in place; a real hand edit, a foreign commit and a note that is not the module's own are left alone; the two refusals are told apart.
//
//   node --test test/library-notes-backfill.test.mjs
//
// Invented documents only, in a throwaway root and a throwaway git checkout on a branch named wip; nothing leaves this machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-nbf-'));
const store = await import('../store.mjs');
const N = await import('../library-notes.mjs');
const { sha } = await import('../hub-posts.mjs');
const { DEFAULT_TEMPLATE } = await import('../blyg-note.mjs');

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } });
function site() {
  const top = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-nbf-site-'));
  git(top, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(top, '_notes'));
  fs.writeFileSync(path.join(top, '_notes', 'old.md'), '---\ncreated: 2020-01-01\nreleased: "2020-01-01"\nblyg: true\nblyg_id: "00000000000000000000000000"\n---\nAn old post.\n');
  git(top, 'add', '-A'); git(top, 'commit', '-q', '-m', 'first');
  git(top, 'checkout', '-q', '-b', 'wip');
  return { top, folder: path.join(top, '_notes'), filename: '${slug}.md', template: DEFAULT_TEMPLATE, escape: 'liquid', timezone: 'UTC', drafts_url: '' };
}
let S = site();
const mk = () => N.createLibraryNotes({ store, home: () => S, now: () => new Date('2026-12-08T12:00:00Z') });
let counter = 0;
// a fresh book (its own record, its own note) for each test
function newBook() {
  counter += 1;
  const url = `bfp-book://isbn/97800000001${String(counter).padStart(2, '0')}`;
  const page = store.upsertPage({ url, title: `Book ${counter}`, kind: 'book', article_meta: { title: `Book ${counter}`, author: 'A. Writer' } });
  return { url, key: store.pageKey(url), page };
}
const SECTION = '4. The kinetics of an intelligence explosion';
function comment(url, over, passage) {
  const p = store.readPage(url);
  const t = store.addThread(p, { quote: 'The lamp was lit at dusk.', text: 'My thought.', author: 'owner', chapter_no: 13, section: SECTION, ...over });
  const m = t.msgs[0]; m.provenance = 'owner-typed'; m.channel = 'hub-link';
  if (passage) m.gaps = [{ id: 'g1', instruction: 'explain the lamp', mode: 'filled-by-agent', agent: 'claude', text: passage, model: 'claude-x', at: '2026-12-08T10:00:00Z' }];
  store.savePage(p);
  return t.id;
}
const rewritePassage = (url, id, text, figures) => {
  const p = store.readPage(url);
  const g = store.findThread(p, id).msgs[0].gaps[0];
  g.text = text; if (figures) g.figures = figures; else delete g.figures;
  store.savePage(p);
};
const sidecar = () => JSON.parse(fs.readFileSync(path.join(store.DIR, 'library-notes.json'), 'utf8'));
const setSidecar = (f) => { const all = sidecar(); f(all); fs.writeFileSync(path.join(store.DIR, 'library-notes.json'), JSON.stringify(all)); };
const noteOf = (key) => path.join(S.top, sidecar()[key].file);
const commits = (file) => git(S.top, 'log', '--format=%s', '--', path.relative(S.top, file)).trim().split('\n').filter(Boolean);
const OLD_CITE = `ch. 13, ${SECTION}`;
const NEW_CITE = 'ch. 4, The kinetics of an intelligence explosion';
/** Make the note what the FIRST version of this module left: the older citation, no `block` on any entry, committed as the module commits it. */
function asOldCode(key) {
  const f = noteOf(key);
  fs.writeFileSync(f, fs.readFileSync(f, 'utf8').split(NEW_CITE).join(OLD_CITE));
  git(S.top, 'commit', '-q', '--only', '-m', 'Notes on a saved document: Notes on Book (draft, not published)', '--', path.relative(S.top, f));
  setSidecar(all => { for (const e of all[key].entries) delete e.block; all[key].ours = sha(fs.readFileSync(f, 'utf8')); });
}
const PASS_OLD = 'A lamp gives light.';
const PASS_NEW = 'A lamp gives light, as the picture shows.\n\n![The lamp](/assets/imgs/lamp/fig.svg)';

test('a note written by the old code (no block, the older citation) is healed, and the rewrite then lands in place with its picture and the current citation', async () => {
  const b = newBook(), n = mk();
  const t1 = comment(b.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  const t2 = comment(b.url, { quote: 'A second quoted passage.', text: 'Second thought.' });
  assert.equal((await n.append(b.key, t1)).ok, true);
  assert.equal((await n.append(b.key, t2)).ok, true);
  asOldCode(b.key);
  const f = noteOf(b.key);
  assert.match(fs.readFileSync(f, 'utf8'), /> — A\. Writer, \*Book \d+\*, ch\. 13, 4\. The kinetics/);
  assert.ok(sidecar()[b.key].entries.every(e => !('block' in e)));
  // the passage is written again, with a picture; the record has moved on from what the note holds, so only the history can prove the note is the module's own
  rewritePassage(b.url, t1, PASS_NEW, [{ path: 'assets/imgs/lamp/fig.svg' }]);
  const before = commits(f).length;
  const r = await n.refresh(b.key, t1);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.changed, 1);
  const text = fs.readFileSync(f, 'utf8');
  assert.match(text, /A lamp gives light, as the picture shows\./);
  assert.match(text, /!\[The lamp\]\(\/assets\/imgs\/lamp\/fig\.svg\)/);
  assert.doesNotMatch(text, /\nA lamp gives light\.\n|A lamp gives light\.\[\/TK\]/);
  assert.match(text, /blyg_figures:\n {2}- "assets\/imgs\/lamp\/fig\.svg"/);
  assert.match(text, /> — A\. Writer, \*Book \d+\*, ch\. 4, The kinetics of an intelligence explosion/, 'the current citation form for the rewritten entry');
  assert.match(text, /ch\. 13, 4\. The kinetics[^\n]*\n\nSecond thought\./, 'the other entry is untouched, in its old form');
  assert.equal((text.match(/Second thought\./g) || []).length, 1);
  assert.equal((text.match(/Why\?/g) || []).length, 1, 'the same entry, never a second one');
  assert.equal(commits(f).length, before + 1);
  assert.ok(sidecar()[b.key].entries.every(e => typeof e.block === 'string' && e.block));
  assert.equal(git(S.top, 'status', '--porcelain'), '');
  assert.equal(n.noteSay(b.key, t1), '');
});

test('status and append heal it too, without a rewrite; nothing in the note changes by the backfill; running it again changes nothing', async () => {
  const b = newBook(), n = mk();
  const t1 = comment(b.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  const t2 = comment(b.url, { quote: 'Another quoted passage.', text: 'Second thought.' });
  await n.append(b.key, t1); await n.append(b.key, t2);
  asOldCode(b.key);
  const f = noteOf(b.key);
  const text0 = fs.readFileSync(f, 'utf8');
  const n0 = commits(f).length;
  // (the record still holds the passage the note holds: proof A, the module's own rendering of the first citation form)
  assert.equal(n.status(b.key).entries, 2);
  const healed = sidecar()[b.key].entries.map(e => e.block);
  assert.ok(healed.every(x => typeof x === 'string' && x.length > 10));
  assert.equal(healed.join('\n\n'), N.splitNote(text0).body, 'the cut joins back to the body exactly');
  assert.match(healed[0], /ch\. 13, 4\. The kinetics/);
  assert.equal(fs.readFileSync(f, 'utf8'), text0);
  assert.equal(commits(f).length, n0);
  const side1 = fs.readFileSync(path.join(store.DIR, 'library-notes.json'), 'utf8');
  n.status(b.key); n.status(b.key);
  assert.equal(fs.readFileSync(path.join(store.DIR, 'library-notes.json'), 'utf8'), side1, 'idempotent');
  // append on a fresh document of the same shape: healed first, then the new entry is added after the old ones
  const c = newBook();
  const u1 = comment(c.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  await n.append(c.key, u1);
  asOldCode(c.key);
  rewritePassage(c.url, u1, 'The passage was rewritten since.');           // proof B only
  const u2 = comment(c.url, { quote: 'Later quoted passage.', text: 'Later thought.' });
  const a = await n.append(c.key, u2);
  assert.equal(a.ok, true, JSON.stringify(a));
  assert.ok(sidecar()[c.key].entries.every(e => typeof e.block === 'string' && e.block));
  const out = fs.readFileSync(noteOf(c.key), 'utf8');
  assert.match(out, /ch\. 13, 4\. The kinetics[\s\S]*Later quoted passage\.\n>\n> — A\. Writer, \*Book \d+\*, ch\. 4, The kinetics[^\n]*\n\nLater thought\./);
});

test('a real hand edit is never clobbered: uncommitted, or committed by the owner: the note is left alone and the thread says it was edited by hand', async () => {
  for (const how of ['uncommitted', 'committed']) {
    const b = newBook(), n = mk();
    const t1 = comment(b.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
    await n.append(b.key, t1);
    asOldCode(b.key);
    const f = noteOf(b.key);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace('Why?', 'Why on earth?'));          // the owner's own words in the entry
    if (how === 'committed') git(S.top, 'commit', '-q', '-am', 'owner edit');
    rewritePassage(b.url, t1, PASS_NEW, [{ path: 'assets/imgs/lamp/fig.svg' }]);
    const was = fs.readFileSync(f, 'utf8');
    const r = await n.refresh(b.key, t1);
    assert.equal(r.ok, false, how);
    assert.equal(r.code, 'hand-edited', how);
    assert.equal(r.say, N.NOTE_SAY.hand);
    assert.equal(fs.readFileSync(f, 'utf8'), was, `${how}: the file is as the owner left it`);
    assert.ok(sidecar()[b.key].entries.every(e => !e.block), `${how}: nothing was backfilled`);
    assert.equal(n.noteSay(b.key, t1), N.NOTE_SAY.hand);
    git(S.top, 'checkout', '-q', '--', '.');
  }
});

test('a note whose history holds a commit that is not the module\'s own is left alone, even when the working file is HEAD', async () => {
  const b = newBook(), n = mk();
  const t1 = comment(b.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  await n.append(b.key, t1);
  asOldCode(b.key);
  const f = noteOf(b.key);
  // another tool touches the file (a trailing note in the body, committed): the body is no longer what the module wrote
  fs.appendFileSync(f, '\nAdded by another tool.\n');
  git(S.top, 'commit', '-q', '-am', 'another tool: add a line');
  assert.equal(git(S.top, 'status', '--porcelain'), '');
  rewritePassage(b.url, t1, PASS_NEW);
  const was = fs.readFileSync(f, 'utf8');
  const r = await n.refresh(b.key, t1);
  assert.deepEqual([r.ok, r.code], [false, 'hand-edited']);
  assert.equal(fs.readFileSync(f, 'utf8'), was);
  assert.ok(sidecar()[b.key].entries.every(e => !e.block));
  // and a foreign commit that did not change a word still does not make the cut provable by history (only the module's own rendering can): left alone as well
  const c = newBook();
  const u1 = comment(c.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  await n.append(c.key, u1);
  asOldCode(c.key);
  const g = noteOf(c.key);
  git(S.top, 'commit', '-q', '--allow-empty', '-m', 'unrelated');
  fs.writeFileSync(g, fs.readFileSync(g, 'utf8') + '\n');
  git(S.top, 'commit', '-q', '-am', 'owner: a blank line');
  rewritePassage(c.url, u1, 'Rewritten since.');
  assert.equal((await n.refresh(c.key, u1)).ok, false);
  assert.ok(sidecar()[c.key].entries.every(e => !e.block));
});

test('the two refusals are told apart: edited by hand, or the earlier passage could not be found', async () => {
  const b = newBook(), n = mk();
  const t1 = comment(b.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  await n.append(b.key, t1);
  assert.notEqual(N.NOTE_SAY.hand, N.NOTE_SAY.lost);
  // the note is exactly what the module wrote, but the stored text of the entry is not in it (a damaged sidecar): not the owner's doing, and not said to be
  setSidecar(all => { all[b.key].entries[0].block = 'A passage that is not in the note at all.'; });
  const rewrite = () => { rewritePassage(b.url, t1, PASS_NEW); };
  rewrite();
  const r = await n.refresh(b.key, t1);
  assert.deepEqual([r.ok, r.code, r.say], [false, 'not-found', N.NOTE_SAY.lost]);
  assert.doesNotMatch(r.say, /by hand/);
  assert.equal(n.noteSay(b.key, t1), N.NOTE_SAY.lost);
});

test('a stale sentence is cleared once the entry is updated', async () => {
  const b = newBook(), n = mk();
  const t1 = comment(b.url, { text: 'Why?\n/tk explain the lamp\n' }, PASS_OLD);
  await n.append(b.key, t1);
  asOldCode(b.key);
  setSidecar(all => { all[b.key].says = { [t1]: 'hand' }; });
  assert.equal(n.noteSay(b.key, t1), N.NOTE_SAY.hand);
  rewritePassage(b.url, t1, PASS_NEW);
  const r = await n.refresh(b.key, t1);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(n.noteSay(b.key, t1), '');
  assert.equal(sidecar()[b.key].says && sidecar()[b.key].says[t1], undefined);
});

test('the checks themselves: a body that is not the sum of its entries, a boundary that is not unique, trailing whitespace only', () => {
  assert.deepEqual(N.matchRendered('a\n\nb\n', [['a'], ['x', 'b']]), ['a', 'b']);
  assert.equal(N.matchRendered('a\n\nb changed', [['a'], ['b']]), null);
  assert.equal(N.matchRendered('a\n\nb\n\nc', [['a'], ['b']]), null);
  const e = (block, ...quotes) => ({ block, quotes });
  assert.deepEqual(N.cutByEntries('> q1\n>\n> — c\n\nwords one\n\n> q2\n>\n> — c\n\nwords two', [e('', '> q1'), e('', '> q2')]), ['> q1\n>\n> — c\n\nwords one', '> q2\n>\n> — c\n\nwords two']);
  assert.equal(N.cutByEntries('> q1\n\nwords\n\n> q2\n\nmore\n\n> q2\n\nagain', [e('', '> q1'), e('', '> q2')]), null, 'the second entry\'s beginning is found twice');
  assert.equal(N.cutByEntries('> q1\n\nwords', [e('', '> q1'), e('', '> q2')]), null, 'the second entry is not there');
  assert.equal(N.cutByEntries('> zz\n\nwords', [e('', '> q1')]), null, 'the first entry does not begin as its comment says');
});
