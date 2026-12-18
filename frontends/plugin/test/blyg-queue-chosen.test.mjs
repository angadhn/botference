// blyg-queue-chosen.test.mjs — SEVERAL DRAFTS ON ONE POST, PUBLISHED AS ONE POST (scope `chosen`, pressed by the Hub link only).
// The real queue and runner with the fake command set, in a throwaway git work tree; no network, no real site.
//   two and three drafts → ONE queue entry, ONE run, ONE note with every section, in the order named; a draft on another page, and one
//   on the page that is not named, are left out; one draft alone is the plain press; a failure publishes none; a draft deleted between the
//   press and the run stops the whole post (every draft goes back to a draft); an edit after the press is not in the post; the owner's own
//   drawer cannot send it; a draft inside a waiting post cannot be pressed alone.
//
//   node --test test/blyg-queue-chosen.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as R from '../blyg-run.mjs';
import * as Q from '../blyg-queue.mjs';
import { makeRig, until, mine } from './blyg-rig.mjs';

const POST_PAGE = 'https://blyg.example.test/notes/t/aaaa/';
const OTHER_PAGE = 'https://blyg.example.test/notes/t/bbbb/';
const hubDraft = (id, quote, text, ts = `${id}-1`) => ({ id, via: 'hub-link', quote, msgs: [mine(text, { ts, channel: 'hub-link' })] });
const page = (url, threads) => ({ url, title: 'A made-up post', threads });

function boot(rig, pages) {
  const home = { ...rig.home, confirm: 'never', plan_guard: ['--only-note'] };
  const store = new Map(pages.map(p => [p.url, p]));
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }),
    readPage: url => store.get(url), savePage: p => store.set(p.url, p), onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: url => store.get(url), confirmNow: () => home.confirm, log: () => {}, broadcast: () => {}, fillCheckMs: 20 });
  const hub = (url, threadId, extra = {}) => q.press({ page: store.get(url), threadId, scope: 'one', shown: home.confirm, by: 'hub-link', ...extra });
  const together = (url, ids, extra = {}) => hub(url, ids[0], { scope: 'chosen', threadIds: ids, ...extra });
  const entries = () => q.view().entries;
  return { q, pub, store, hub, together, entries, stateOf: id => entries().find(e => e.id === id).state };
}
const published = rig => rig.calls().filter(c => c.step === 'publish');
const noteFiles = rig => fs.readdirSync(rig.folder).filter(n => n.endsWith('.md'));
const allNotes = rig => noteFiles(rig).map(n => fs.readFileSync(path.join(rig.folder, n), 'utf8')).join('\n=====\n');

test('TWO DRAFTS on one post become ONE entry, ONE run and ONE post holding both sections; both threads end published at one address', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('d1', 'the first passage of words', 'My answer to the first.'), hubDraft('d2', 'the second passage of words', 'My answer to the second.')]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  assert.ok(r.ok && r.queued, JSON.stringify(r));
  assert.deepEqual(b.entries().map(e => e.thread_ids), [['d1', 'd2']], 'one entry that names both threads');
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  assert.equal(published(rig).length, 1, 'one publish run, not two');
  assert.equal(noteFiles(rig).length, 1, 'one note');
  const note = allNotes(rig);
  for (const s of ['My answer to the first.', 'My answer to the second.', 'the first passage of words', 'the second passage of words']) assert.ok(note.includes(s), `the note holds: ${s}`);
  const [a, c] = p.threads.map(x => x.blyg_published && x.blyg_published.permalink);
  assert.ok(a && a === c, 'the same address on both threads');
  assert.equal(b.entries()[0].result.version, 1);
});

test('THREE DRAFTS: one post; the sections go in the order the press names them, not the order they were written', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.'), hubDraft('d3', 'passage number three here', 'Comment THREE.')]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  const r = await b.together(POST_PAGE, ['d3', 'd1', 'd2']);
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  assert.equal(published(rig).length, 1);
  const note = allNotes(rig);
  const at = s => note.indexOf(s);
  assert.ok(at('Comment THREE.') >= 0 && at('Comment THREE.') < at('Comment ONE.') && at('Comment ONE.') < at('Comment TWO.'), 'the order named: three, one, two');
  assert.equal(new Set(p.threads.map(x => x.blyg_published.permalink)).size, 1, 'one address for all three');
});

test('A DRAFT ON ANOTHER PAGE, and one on this page that is not named, are left out', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.'), hubDraft('d3', 'passage number three here', 'Comment THREE.')]);
  const o = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Comment ELSEWHERE.')]);
  const b = boot(rig, [p, o]); t.after(() => b.q.stop());
  const r = await b.together(POST_PAGE, ['d1', 'd3']);
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  const note = allNotes(rig);
  assert.ok(note.includes('Comment ONE.') && note.includes('Comment THREE.'));
  assert.ok(!note.includes('Comment TWO.') && !note.includes('Comment ELSEWHERE.'), 'neither is in it');
  assert.ok(!p.threads[1].blyg_published && !o.threads[0].blyg_published, 'both still drafts');
});

test('ONE DRAFT ALONE is the plain press: scope one, no thread_ids; and `chosen` needs two or more', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.')]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  const one = await b.together(POST_PAGE, ['d1']);
  assert.deepEqual([one.ok, one.status], [false, 400], 'a post of one named draft is refused: it is the plain press');
  const r = await b.hub(POST_PAGE, 'd1');
  assert.ok(r.ok && r.queued);
  assert.equal(b.entries()[0].thread_ids, undefined, 'the entry carries no list');
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  assert.equal(published(rig).length, 1);
});

test('THE REFUSALS: the owner\'s drawer cannot send it; a list with another scope; a name twice; an unknown name; an addition; a draft already published', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.'), { ...hubDraft('d3', 'passage number three here', 'Comment THREE.'), blyg_published: { at: '2026-11-20T10:00:00Z', permalink: '/b/x/' } }]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  const refused = async (what, got, status) => { assert.equal(got.ok, false, what); assert.equal(got.status, status, `${what}: ${got.error}`); };
  await refused('by the owner', await b.q.press({ page: p, threadId: 'd1', scope: 'chosen', threadIds: ['d1', 'd2'], shown: 'never', by: 'owner' }), 400);
  await refused('a list with scope one', await b.hub(POST_PAGE, 'd1', { threadIds: ['d1', 'd2'] }), 400);
  await refused('chosen with no list', await b.hub(POST_PAGE, 'd1', { scope: 'chosen' }), 400);
  await refused('a name twice', await b.together(POST_PAGE, ['d1', 'd1']), 400);
  await refused('the thread pressed is not in the list', await b.hub(POST_PAGE, 'd1', { scope: 'chosen', threadIds: ['d2', 'd3'] }), 400);
  await refused('an unknown name', await b.together(POST_PAGE, ['d1', 'nope']), 409);
  await refused('a published draft', await b.together(POST_PAGE, ['d1', 'd3']), 409);
  await refused('an addition', await b.together(POST_PAGE, ['d1', 'd2'], { join: 'add', post: 'x', postVersion: '1' }), 400);
  assert.equal(b.entries().length, 0, 'nothing was queued by any of them');
  assert.equal(rig.calls().length, 0);
});

test('A FAILED RUN publishes none: one entry failed, every thread still a draft, no second run', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  rig.control({ plan: 'fail' });
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  await until(() => b.stateOf(r.queued.id) === 'failed', 'the failure', 20000);
  assert.equal(rig.calls().filter(c => c.step === 'plan').length, 1, 'one run was tried, not one for each draft');
  assert.equal(b.entries().length, 1, 'one entry, so one answer for both drafts');
  assert.ok(p.threads.every(x => !x.blyg_published), 'neither is published');
  assert.equal(published(rig).length, 0);
});

test('A DRAFT DELETED between the press and the run stops the whole post: nothing written, none published, the queue takes it out for the Hub to hand every draft back', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const busy = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Something else first.')]);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [busy, p]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.hub(OTHER_PAGE, 'o1');
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  assert.ok(r.queued, 'queued behind the one running');
  p.threads = p.threads.filter(x => x.id !== 'd2');   // the owner deletes one on the computer
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'cancelled', 'taken out', 20000);
  const e = b.entries().find(x => x.id === r.queued.id);
  assert.deepEqual([e.cancelled_for, e.thread_ids], ['chosen-changed', ['d1', 'd2']]);
  assert.ok(!p.threads[0].blyg_published, 'the other draft is not published');
  assert.ok(!allNotes(rig).includes('Comment ONE.'), 'nothing of the post was written');
});

test('A DRAFT EDITED between the press and the run: the post holds the draft as it was pressed (both are in it, once)', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const busy = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Something else first.')]);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [busy, p]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.hub(OTHER_PAGE, 'o1');
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  p.threads[1].msgs[0].text = 'Comment TWO, changed afterwards.';
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  const note = allNotes(rig);
  assert.ok(note.includes('Comment TWO.') && !note.includes('changed afterwards'), 'as pressed');
});

test('A DRAFT INSIDE A WAITING POST cannot be pressed alone, nor named in another post; the two press the same drafts at most once', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const busy = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Something else first.')]);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.'), hubDraft('d3', 'passage number three here', 'Comment THREE.')]);
  const b = boot(rig, [busy, p]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.hub(OTHER_PAGE, 'o1');
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  assert.ok(r.queued);
  const alone = await b.hub(POST_PAGE, 'd2');
  assert.deepEqual([alone.ok, alone.status], [false, 409], 'd2 is in the waiting post');
  const again = await b.together(POST_PAGE, ['d2', 'd3']);
  assert.deepEqual([again.ok, again.status], [false, 409]);
  assert.equal(b.entries().filter(e => e.page_url === POST_PAGE).length, 1);
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
});

// ---- review fixes: the drawer cannot reshape a waiting post; the lead is as removable as any; the post links back ----
const drawerPress = (b, url, id, extra = {}) => b.q.press({ page: b.store.get(url), threadId: id, scope: 'one', shown: 'never', by: 'owner', ...extra });
const stackOf = (b, id) => b.entries().find(e => e.id === id);

test('THE DRAWER pressing the LEAD (or any named draft) of a waiting post is refused, and the post stays exactly as it was', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const busy = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Something else first.')]);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.'), hubDraft('d3', 'passage number three here', 'Comment THREE.')]);
  const b = boot(rig, [busy, p]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.hub(OTHER_PAGE, 'o1');
  const r = await b.together(POST_PAGE, ['d1', 'd2', 'd3']);
  const before = JSON.stringify(stackOf(b, r.queued.id));
  for (const id of ['d1', 'd2', 'd3']) {
    for (const extra of [{}, { scope: 'above' }, { look: true }]) {
      const got = await drawerPress(b, POST_PAGE, id, extra);
      assert.deepEqual([got.ok, got.status], [false, 409], `${id} ${JSON.stringify(extra)}: ${got.error}`);
      assert.match(got.error, /in a post of several drafts/);
    }
  }
  assert.equal(JSON.stringify(stackOf(b, r.queued.id)), before, 'the waiting post was not touched');
  assert.equal(b.entries().filter(e => e.page_url === POST_PAGE).length, 1, 'no second entry');
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  assert.equal(published(rig).filter(() => true).length, 2, 'the other page and the one post: two runs');
  assert.equal(new Set(p.threads.map(x => x.blyg_published.permalink)).size, 1);
});

test('A POST OF CHOSEN DRAFTS SET ASIDE FOR A LOOK ("needs a look"): the drawer\'s look at any of its drafts is refused; the post stays whole and set aside', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const p = page(POST_PAGE, [hubDraft('e1', 'an earlier passage here', 'Earlier comment.'), hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  rig.control({ plan: 'hold' });
  const first = await b.hub(POST_PAGE, 'e1');
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  assert.ok(first.ok && r.ok, JSON.stringify([first, r]));
  rig.control({ plan: 'fail' });
  await until(() => b.stateOf(first.queued.id) === 'failed', 'the first failed', 20000);
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'needs_look', 'set aside', 20000);
  const before = JSON.stringify(stackOf(b, r.queued.id));
  for (const id of ['d1', 'd2']) {
    const got = await drawerPress(b, POST_PAGE, id, { look: true });
    assert.deepEqual([got.ok, got.status], [false, 409], `${id}: ${got.error}`);
  }
  const e = stackOf(b, r.queued.id);
  assert.equal(JSON.stringify(e), before, 'unchanged');
  assert.deepEqual([e.state, e.thread_ids], ['needs_look', ['d1', 'd2']]);
});

for (const [what, change] of [
  ['DELETED', p => { p.threads = p.threads.filter(x => x.id !== 'd1'); }],
  ['PUBLISHED meanwhile', p => { p.threads[0].blyg_published = { at: '2026-11-20T10:00:00Z', permalink: '/b/x/' }; }],
]) test(`THE LEAD DRAFT ${what} before the run: the whole post is taken out with chosen-changed, nothing written`, async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const busy = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Something else first.')]);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [busy, p]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.hub(OTHER_PAGE, 'o1');
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  change(p);
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'cancelled', 'taken out', 20000);
  const e = stackOf(b, r.queued.id);
  assert.deepEqual([e.cancelled_for, e.thread_ids], ['chosen-changed', ['d1', 'd2']]);
  assert.ok(!allNotes(rig).includes('Comment TWO.'), 'nothing of the post was written');
  assert.ok(!p.threads.find(x => x.id === 'd2').blyg_published, 'the other draft is not published');
});

test('A POST OF CHOSEN DRAFTS links back to the owner\'s earlier reply on the post, as a single new post does', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const earlier = { ...hubDraft('x0', 'an old passage here', 'An old comment.'), blyg_published: { at: '2026-11-20T10:00:00Z', title: 'An earlier reply', address: 'https://blyg.example.test/b/earlier/', permalink: 'https://blyg.example.test/b/earlier/' } };
  const p = page(POST_PAGE, [earlier, hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [p]); t.after(() => b.q.stop());
  const r = await b.together(POST_PAGE, ['d1', 'd2']);
  await until(() => b.stateOf(r.queued.id) === 'published', 'the post', 20000);
  assert.match(allNotes(rig), /Earlier: \[An earlier reply\]\(https:\/\/blyg\.example\.test\/b\/earlier\/\)/);
});

test('A DRAFT ALREADY WAITING ON ITS OWN: naming it in a post of several drafts is refused with words that say so (not the words for a draft inside a post)', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const busy = page(OTHER_PAGE, [hubDraft('o1', 'a passage of another post', 'Something else first.')]);
  const p = page(POST_PAGE, [hubDraft('d1', 'passage number one here', 'Comment ONE.'), hubDraft('d2', 'passage number two here', 'Comment TWO.')]);
  const b = boot(rig, [busy, p]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.hub(OTHER_PAGE, 'o1');
  assert.ok((await b.hub(POST_PAGE, 'd1')).ok);
  const got = await b.together(POST_PAGE, ['d1', 'd2']);
  assert.deepEqual([got.ok, got.status], [false, 409]);
  assert.match(got.error, /already waiting to be published on its own/);
  assert.doesNotMatch(got.error, /post of several drafts/);
  rig.control({});
});
