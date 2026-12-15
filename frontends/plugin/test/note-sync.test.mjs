// note-sync.test.mjs — a published post's NOTE FILE is the one source of truth for its text.
//
//   node --test test/note-sync.test.mjs
//
// A throwaway git work tree with a notes folder (blyg-rig.mjs) and the fake command set; nothing touches a real site. What is asserted:
// the reproduction (a note edited directly was not what the composer showed, and the next publish from the composer undid it); the
// named states and the one function that decides them; the inverse of what the publisher wrote, for a note with things the composer
// does not model (extra front matter keys, wikilinks, a quote block with its source line, a title); and that nothing is lost in either
// direction when both sides changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as R from '../blyg-run.mjs';
import { renderShortNote } from '../blyg-note.mjs';
import { SYNC_STATES, decideSync, composerFromNote, carryFront, frontGroups, silentLinksOf, ADOPT_REFUSALS } from '../note-sync.mjs';
import { makeRig, until, mine, ID, FAKE } from './blyg-rig.mjs';

const NOW = new Date('2026-12-01T12:00:00Z');
const WEB = 'https://example.test/a';
const EDIT = rig => ({ plan_edit: [process.execPath, FAKE, rig.log, rig.ctl, 'plan_edit', '{note}', '{changelog}'], apply_edit: [process.execPath, FAKE, rig.log, rig.ctl, 'apply_edit', '{note}', '{changelog}'],
  publish_edit: [process.execPath, FAKE, rig.log, rig.ctl, 'publish_edit', '{note}', '{changelog}'] });
const webThread = (text, extra = {}) => ({ id: 't1', quote: 'The quoted passage.', msgs: [mine(text, { ts: '1' })], ...extra });
const webPage = threads => ({ url: WEB, title: 'A page', threads });

/** A publisher over a rig, one page, and a way to publish the page's first thread (as the drawer would). */
function boot(rig, page, home) {
  const pages = new Map([[page.url, page]]);
  const events = [];
  const posts = path.join(rig.out, 'blyg-publish-posts.json');
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), now: () => NOW, broadcast: ev => events.push(ev),
    readConfig: () => ({ blyg_home: home }), readPage: url => pages.get(url), savePage: p => pages.set(p.url, p) });
  const live = () => pages.get(page.url);
  const start = (extra = {}) => pub.start({ page: live(), threadId: 't1', scope: 'one', shown: 'always', ...extra });
  const mode = () => pub.current().mode;
  async function publish() {
    const s = await start(); assert.ok(s.ok, s.error);
    await until(() => mode() === 'planned', 'planned');
    const v = pub.current();
    await pub.confirm({ id: v.id, token: v.token });
    await until(() => mode() === 'published', 'published');
    return JSON.parse(fs.readFileSync(posts, 'utf8'));
  }
  return { pub, pages, events, posts, live, start, mode, publish, noteFile: () => { const rel = Object.values(JSON.parse(fs.readFileSync(posts, 'utf8')))[0].note_rel; return path.join(rig.top, rel); } };
}
const fresh = (t, extra = {}) => { const rig = makeRig({ discard: true }); t.after(rig.done); return { rig, home: { ...rig.home, commands: { ...rig.home.commands, ...EDIT(rig) }, ...extra } }; };
const edit = (file, from, to) => { const s = fs.readFileSync(file, 'utf8'); assert.ok(s.includes(from), `the note has ${from}`); fs.writeFileSync(file, s.replace(from, to)); };
const textOf = b => b.live().threads[0].msgs[0].text;

// ---- the one function ----------------------------------------------------------------------------------------------------
test('decideSync: the states are one named list and one function decides them from the two facts', () => {
  assert.deepEqual([...SYNC_STATES], ['unknown', 'same', 'composer-changed', 'file-changed', 'both-changed']);
  const rows = [
    // recorded, file, composerMoved → state
    ['a', 'a', false, 'same'], ['a', 'a', true, 'composer-changed'], ['a', 'a', null, 'composer-changed'],
    ['a', 'b', false, 'file-changed'], ['a', 'b', true, 'both-changed'], ['a', 'b', null, 'both-changed'],
    ['', 'b', false, 'unknown'], ['a', '', true, 'unknown'], [undefined, undefined, false, 'unknown'],
  ];
  for (const [recordedSha, fileSha, composerMoved, want] of rows) assert.equal(decideSync({ recordedSha, fileSha, composerMoved }), want, JSON.stringify([recordedSha, fileSha, composerMoved]));
  // every state the function can answer is in the list, and every state in the list is reachable
  const got = new Set();
  for (const a of ['', 'a']) for (const b of ['', 'a', 'b']) for (const c of [false, true, null]) got.add(decideSync({ recordedSha: a, fileSha: b, composerMoved: c }));
  assert.deepEqual([...got].sort(), [...SYNC_STATES].sort());
});

// ---- THE REPRODUCTION --------------------------------------------------------------------------------------------------------
test('REPRODUCTION: a published note edited directly is what the composer shows next, and a publish from the composer no longer undoes the edit', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('I think the plan is sound, and the budget is fine.')]), home);
  await b.publish();
  const file = b.noteFile();
  // an agent (or the owner, in their editor) fixes two things in the note itself and publishes it with the site's own command
  edit(file, 'the plan is sound', 'the plan is sound enough');
  edit(file, 'the budget is fine', 'the budget is [[Budget 2026]]');
  const edited = fs.readFileSync(file, 'utf8');
  // THE BUG, as it was: the composer's copy is the older text (this is the thread's own message, which the drawer shows)
  assert.equal(textOf(b), 'I think the plan is sound, and the budget is fine.', 'the copy the plugin kept is older than the note');
  // opening the post now reads the note
  const r = b.pub.syncPage({ page: b.live() });
  assert.deepEqual(r.posts.map(p => [p.state, p.adopted]), [['file-changed', true]]);
  assert.equal(textOf(b), 'I think the plan is sound enough, and the budget is [[Budget 2026]].', 'the composer now shows what the note says');
  assert.equal(fs.readFileSync(file, 'utf8'), edited, 'the note itself was not touched');
  // publishing from the composer with no change of its own does not rebuild the note from an older copy
  const again = await b.start();
  assert.deepEqual([again.ok, again.error], [false, 'Nothing has changed since you published this.']);
  assert.equal(fs.readFileSync(file, 'utf8'), edited);
});

// ---- the three states at open -----------------------------------------------------------------------------------------------
test('same: nothing to do, nothing written; composer-changed: the composer is left alone and publishes as it always did', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('First words.')]), home);
  await b.publish();
  const file = b.noteFile();
  const bytes = fs.readFileSync(file, 'utf8');
  assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts.map(p => p.state), ['same']);
  // unsaved changes in the composer, note untouched
  b.live().threads[0].msgs[0].text = 'First words, sharper.';
  const r = b.pub.syncPage({ page: b.live() });
  assert.deepEqual(r.posts.map(p => [p.state, p.adopted]), [['composer-changed', false]]);
  assert.equal(textOf(b), 'First words, sharper.', 'the composer\'s own change is kept');
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  const s = await b.start();
  assert.ok(s.ok, s.error);
  assert.equal(s.view.kind, 'edit');
  await until(() => b.mode() === 'planned', 'planned');
  assert.match(fs.readFileSync(file, 'utf8'), /First words, sharper\./);
});

test('file-changed: the composer takes the note\'s words, the record follows, and the next change is judged against the note', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('Alpha beta gamma.')]), home);
  const rec0 = Object.values(await b.publish())[0];
  edit(b.noteFile(), 'beta', 'BETA');
  const r = b.pub.syncPage({ page: b.live() });
  assert.deepEqual(r.posts.map(p => [p.state, p.adopted]), [['file-changed', true]]);
  assert.equal(textOf(b), 'Alpha BETA gamma.');
  const rec1 = Object.values(JSON.parse(fs.readFileSync(b.posts, 'utf8')))[0];
  assert.notEqual(rec1.note_sha, rec0.note_sha, 'the record holds the note\'s hash now');
  assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts.map(p => p.state), ['same'], 'and it is the same from then on: no loop');
  // a change made in the composer after that is an ordinary new version, with no question about the earlier edit
  b.live().threads[0].msgs[0].text = 'Alpha BETA gamma delta.';
  const s = await b.start();
  assert.ok(s.ok, s.error);
  await until(() => b.mode() === 'planned', 'planned');
  assert.match(fs.readFileSync(b.noteFile(), 'utf8'), /Alpha BETA gamma delta\./);
});

test('both-changed: nothing is overwritten at open; the save shows both texts and the owner chooses (keep, use the note, or rebuild)', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('One. Two. Three.')]), home);
  await b.publish();
  const file = b.noteFile();
  edit(file, 'Two.', 'Two (from the note).');
  b.live().threads[0].msgs[0].text = 'One. Two. Three (from the composer).';
  const noteBytes = fs.readFileSync(file, 'utf8');
  const r = b.pub.syncPage({ page: b.live() });
  assert.deepEqual(r.posts.map(p => [p.state, p.adopted]), [['both-changed', false]]);
  assert.equal(textOf(b), 'One. Two. Three (from the composer).', 'the composer is not overwritten');
  assert.equal(fs.readFileSync(file, 'utf8'), noteBytes, 'the note is not overwritten');
  // at the save: the question carries both texts, nothing is written, nothing runs
  const calls = rig.calls().length;
  const ask = await b.start();
  assert.deepEqual([ask.ok, ask.status, ask.error], [false, 409, R.OUTSIDE_SAY]);
  assert.equal(ask.outside.state, 'both-changed');
  assert.equal(ask.outside.file, 'One. Two (from the note). Three.');
  assert.equal(ask.outside.mine, 'One. Two. Three (from the composer).');
  assert.equal(fs.readFileSync(file, 'utf8'), noteBytes);
  assert.equal(rig.calls().length, calls);
  // CHOICE 1, keep: the drawer sends nothing more; both stay as they are (asserted above). CHOICE 2, use the note's words:
  const use = await b.start({ outside: 'adopt' });
  assert.deepEqual([use.ok, use.error, use.sync], [false, R.ADOPTED_SAY, { state: 'both-changed', adopted: true }]);
  assert.equal(textOf(b), 'One. Two (from the note). Three.');
  assert.equal(fs.readFileSync(file, 'utf8'), noteBytes, 'adopting writes nothing to the note');
  assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts.map(p => p.state), ['same']);
  // CHOICE 3, rebuild from the composer: the old path, as before
  const { rig: rig2, home: home2 } = fresh(t);
  const c = boot(rig2, webPage([webThread('One. Two. Three.')]), home2);
  await c.publish();
  edit(c.noteFile(), 'Two.', 'Two (from the note).');
  c.live().threads[0].msgs[0].text = 'One. Two. Three (from the composer).';
  const rebuilt = await c.start({ outside: 'replace' });
  assert.ok(rebuilt.ok, rebuilt.error);
  await until(() => c.mode() === 'planned', 'planned');
  assert.match(fs.readFileSync(c.noteFile(), 'utf8'), /Three \(from the composer\)\./);
  assert.ok(!/from the note/.test(fs.readFileSync(c.noteFile(), 'utf8')));
});

test('at the save a note changed since the composer was opened (a stale drawer) is adopted, not overwritten, and nothing is published', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('Stale words here.')]), home);
  await b.publish();
  const file = b.noteFile();
  edit(file, 'Stale', 'Fresh');
  const bytes = fs.readFileSync(file, 'utf8');
  const calls = rig.calls().length;
  const s = await b.start();   // no open check in between
  assert.deepEqual([s.ok, s.error, s.sync], [false, R.FILE_ADOPTED_SAY, { state: 'file-changed', adopted: true }]);
  assert.equal(textOf(b), 'Fresh words here.');
  assert.equal(fs.readFileSync(file, 'utf8'), bytes);
  assert.equal(rig.calls().length, calls, 'nothing ran');
});

test('a post a run is writing right now is left alone at open', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('Words.')]), home);
  await b.publish();
  rig.control({ plan_edit: 'hold' });
  b.live().threads[0].msgs[0].text = 'Words, again.';
  const s = await b.start(); assert.ok(s.ok, s.error);
  assert.ok(R.RUN_LIVE.includes(b.mode()), b.mode());
  edit(b.noteFile(), 'Words, again.', 'Words, once more.');
  assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts, [], 'the run owns the note until it ends');
  assert.equal(textOf(b), 'Words, again.');
  rig.control({});
  await until(() => b.mode() === 'planned', 'planned');
});

test('what cannot be read back is never adopted and the owner is asked as before: a post of several comments, a quote edited in the note, agent passages', async t => {
  { // several comments
    const { rig, home } = fresh(t);
    const page = webPage([webThread('First.', { msgs: [mine('First.', { ts: '1' }), mine('Second.', { ts: '2' })] })]);
    const b = boot(rig, page, home);
    await b.publish();
    edit(b.noteFile(), 'Second.', 'Second, changed.');
    const r = b.pub.syncPage({ page: b.live() });
    assert.deepEqual(r.posts.map(p => [p.state, p.adopted]), [['file-changed', false]]);
    assert.equal(b.live().threads[0].msgs[1].text, 'Second.');
    const ask = await b.start();
    assert.equal(ask.outside.state, 'file-changed');
    assert.equal(ask.outside.file, undefined, 'no text to offer');
  }
  { // the quoted passage changed in the note
    const { rig, home } = fresh(t);
    const b = boot(rig, webPage([webThread('My words.')]), home);
    await b.publish();
    edit(b.noteFile(), '> The quoted passage.', '> A different passage.');
    assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts.map(p => [p.state, p.adopted]), [['file-changed', false]]);
    assert.equal(textOf(b), 'My words.');
  }
  assert.ok(ADOPT_REFUSALS.includes('agents'));
  const agentNote = '---\nblyg: true\nreleased: "2026-12-01"\nblyg_id: "0123456789abcdefghjkmnpqrs"\nblyg_generated:\n  - model: x\n---\nWords.\n';
  assert.deepEqual(composerFromNote(agentNote, { thread: { quote: '' }, page: webPage([]), home: {} }), { ok: false, code: 'agents' });
});

test('a note that is not where it was, or a post with no record, is "unknown": nothing is done', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('Words.')]), home);
  await b.publish();
  const file = b.noteFile();
  fs.rmSync(file);
  assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts.map(p => p.state), ['unknown']);
  const none = boot(rig, webPage([webThread('Words.', { blyg_published: { at: 'x', permalink: '/b/none', version: 1 } })]), home);
  assert.deepEqual(none.pub.syncPage({ page: none.live() }).posts.map(p => p.state), ['unknown']);
});

// ---- the inverse and what the composer does not model -------------------------------------------------------------------------
const render = (page, threads, extra = {}) => renderShortNote({ page, threads, home: { escape: 'liquid', timezone: 'Europe/London' }, now: NOW, slug: 's', id: ID.padEnd(26, 'q').slice(0, 26), ...extra });
const HOME = { escape: 'liquid', timezone: 'Europe/London' };

test('the inverse of the publisher: writing the composer text again gives the same note, for a battery of what owners type', () => {
  const texts = [
    'Plain words.', 'Two paragraphs.\n\nSecond one with a [[wikilink]] and [[Page|an alias]].', '# A typed title\n\nBody after the title.',
    'Before.\n\n/quote\n\nAfter.', '/quote\n\nOnly after.', '# T\n\n/quote\n\nWords with *emphasis* and `code` and > a sign.',
    'A bare address https://example.test/x here, and <https://example.test/y> on purpose.', 'Braces {{ like }} this and <b>html</b>.',
    'A list:\n\n- one\n- two\n\n1. first\n2. second\n\n---\n\nand a rule', 'An own quote:\n\n> said someone\n> over lines\n\nthen words.',
  ];
  for (const text of texts) {
    const page = webPage([]);
    const t = webThread(text);
    const r = render(page, [t]);
    assert.ok(r.ok, `${JSON.stringify(text)}: ${r.error}`);
    const inv = composerFromNote(r.text, { thread: t, page, home: HOME });
    assert.ok(inv.ok, `${JSON.stringify(text)}: ${inv.code}`);
    const again = render(page, [{ ...t, msgs: [{ ...t.msgs[0], text: inv.text }] }]);
    assert.equal(again.text, r.text, `round trip of ${JSON.stringify(text)} (composer says ${JSON.stringify(inv.text)})`);
  }
});

test('the inverse of a quote of a blyg post: the `![[id | label]]` line and its quote lines leave the text and come back from the thread', () => {
  const origin = 'https://blyg.example.test/notes/';
  const page = { url: `${origin}t/${ID}/`, title: 'A made-up post', threads: [], blyg: { status: 'blyg', item: { origin, id: ID, version: 2, page: `${origin}t/${ID}/` } } };
  const t = { id: 't1', quote: 'A sentence.', blyg: { status: 'blyg', id: ID, version: 2, origin, page: page.url, passage: { match: true } }, msgs: [mine('My view.', { ts: '1' })] };
  const r = render(page, [t]);
  assert.ok(r.ok, r.error);
  assert.match(r.text, /!\[\[/);
  const inv = composerFromNote(r.text, { thread: t, page, home: HOME });
  assert.deepEqual([inv.ok, inv.text], [true, 'My view.']);
  assert.equal(render(page, [{ ...t, msgs: [{ ...t.msgs[0], text: inv.text }] }]).text, r.text);
});

test('the front matter the composer does not model is kept when the note is written again: keys, lists, nested maps, comments; the plugin\'s own keys and the title are not carried', () => {
  const old = ['---', 'title: "Old title"', 'created: 2026-12-01', 'aliases: [a, b]', '# kept with its key', 'cssclasses:', '  - wide', 'obsidian:', '  folder: "Posts"', '  pinned: true',
    'tags:', '  - x', '  - y', 'blyg: true', 'blyg_sources:', '  - "https://example.test/gone"', 'blyg_prompts: shown', '---', 'Body.', ''].join('\n');
  const next = '---\ncreated: 2026-12-01\nblyg: true\npermalink: /b/x\n---\nNew body.\n';
  const out = carryFront(old, next);
  assert.deepEqual(frontGroups(old).map(g => g.key), ['title', 'created', 'aliases', 'cssclasses', 'obsidian', 'tags', 'blyg', 'blyg_sources', 'blyg_prompts']);
  assert.equal(out, ['---', 'created: 2026-12-01', 'blyg: true', 'permalink: /b/x', 'aliases: [a, b]', '# kept with its key', 'cssclasses:', '  - wide', 'obsidian:', '  folder: "Posts"', '  pinned: true',
    'tags:', '  - x', '  - y', '---', 'New body.', ''].join('\n'));
  // a key the new note has is the new note's; nothing to carry changes nothing; CRLF is kept
  assert.equal(carryFront(old, out), out);
  assert.equal(carryFront('---\nblyg: true\n---\nx\n', next), next);
  const crlf = carryFront('---\r\naliases: [a]\r\nblyg: true\r\n---\r\nx\r\n', '---\r\nblyg: true\r\n---\r\nnew\r\n');
  assert.equal(crlf, '---\r\nblyg: true\r\naliases: [a]\r\n---\r\nnew\r\n');
});

test('SAVING a post whose note holds what the composer does not model keeps it: extra front matter keys, wikilinks, a quote block with its source line, a typed title', async t => {
  const { rig, home } = fresh(t);
  const b = boot(rig, webPage([webThread('# A typed title\n\nSee [[Another note]] for the long version.')]), home);
  await b.publish();
  const file = b.noteFile();
  // the owner, in their vault, adds keys the composer has never heard of, and a word
  const was = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, was.replace('\n---\n', '\naliases: [Short blyg]\ncssclasses:\n  - wide\nobsidian_id: "n-42"\n---\n').replace('long version', 'long version here'));
  assert.deepEqual(b.pub.syncPage({ page: b.live() }).posts.map(p => [p.state, p.adopted]), [['file-changed', true]]);
  assert.equal(textOf(b), '# A typed title\n\nSee [[Another note]] for the long version here.');
  // the composer edits and saves: the note is written through the ordinary edit path
  b.live().threads[0].msgs[0].text += ' Edited.';
  const s = await b.start(); assert.ok(s.ok, s.error);
  await until(() => b.mode() === 'planned', 'planned');
  const now = fs.readFileSync(file, 'utf8');
  assert.match(now, /^aliases: \[Short blyg\]$/m);
  assert.match(now, /^cssclasses:\n  - wide$/m);
  assert.match(now, /^obsidian_id: "n-42"$/m);
  assert.match(now, /^title: "A typed title"$/m);
  assert.match(now, /See \[\[Another note\]\] for the long version here\. Edited\./);
  assert.match(now, /> The quoted passage\.\n>\n> https:\/\/example\.test\/a/);
  assert.equal((now.match(/^title:/gm) || []).length, 1);
  assert.deepEqual(rig.calls().at(-1).step, 'plan_edit');
});

test('silent links: an address the owner typed bare (and the publisher made clickable) is typed bare again, so it is not made a reference', () => {
  const note = '---\nblyg: true\nblyg_silent_links:\n  - "https://example.test/x"\n---\nSee <https://example.test/x> and <https://example.test/own>.\n';
  assert.deepEqual(silentLinksOf(note), ['https://example.test/x']);
  const inv = composerFromNote(note, { thread: { quote: '' }, page: webPage([]), home: HOME });
  assert.equal(inv.text, 'See https://example.test/x and <https://example.test/own>.');
});
