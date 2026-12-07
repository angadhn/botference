// blyg-queue-add-pending.test.mjs — INCIDENT 3 (2026-12-07): a reply meant as an ADDITION to the owner's earlier post, pressed from the Hub while
// that post was being published (or had failed and waited for the owner), went out as a separate NEW post, because the plugin's answer to
// "what can this be added to" was none mid-run. Now: the earlier post is the one named by the run (earlierPublicOrPending), the addition is
// queued behind its run, made when that run ends, and never becomes a new post; a failed run keeps it waiting with the pause.
//
//   node --test test/blyg-queue-add-pending.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as R from '../blyg-run.mjs';
import * as Q from '../blyg-queue.mjs';
import * as L from '../hub-link.mjs';
import { makeRig, until, sleep, mine, FAKE } from './blyg-rig.mjs';

const EDIT = rig => Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '{changelog}']]));
const pageOf = (n, threads) => ({ url: `https://news.example.test/p${n}`, title: `Page ${n}`, threads });
const typed = (id, text) => ({ id, quote: `A passage ${id}.`, msgs: [mine(text, { ts: `${id}-1`, channel: 'hub-link' })] });
const notes = rig => fs.readdirSync(rig.folder).filter(f => /\.md$/.test(f)).map(f => fs.readFileSync(path.join(rig.folder, f), 'utf8'));

function boot(rig, pages) {
  const home = { ...rig.home, confirm: 'never', plan_guard: ['--only-note'], commands: { ...rig.home.commands, ...EDIT(rig) } };
  const store = new Map(pages.map(p => [p.url, p]));
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }),
    readPage: url => store.get(url), savePage: p => store.set(p.url, p), onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: url => store.get(url), confirmNow: () => 'never', log: () => {},
    broadcast: () => {}, fillCheckMs: 20, verifyCheckMs: 10, verifyBackoffMs: [] });
  // what the server does: the Hub's question, with the page "busy" while a publish of it is queued, running, or failed and waiting for the owner
  const busy = url => q.view().entries.some(x => (Q.OPEN_STATES.includes(x.state) || (x.state === 'failed' && x.paused_by)) && x.page_url === url);
  const earlier = (url, threadId) => pub.earlierPublicOrPending({ page: store.get(url), threadId, busy: busy(url) });
  // a Hub press as pressRecord makes it: the question first, then the press (an addition when the answer names a post)
  const hubPress = (url, threadId) => {
    const e = earlier(url, threadId);
    const add = e && e.post ? { join: 'add', post: e.post, postVersion: String(e.version) } : {};
    return q.press({ page: store.get(url), threadId, scope: 'one', shown: 'never', by: 'hub-link', ...add }).then(r => ({ ...r, asked: e }));
  };
  const linkView = (entryId, run) => L.linkStateOf({ step: 'pressed', entry_id: entryId, page_url: pages[0].url, thread_id: 'x' }, store.get(pages[0].url), { state: q.view().state, entries: q.view().entries, run });
  return { pub, q, store, earlier, hubPress, linkView, entries: () => q.view().entries, stateOf: id => q.view().entries.find(e => e.id === id).state };
}

test('INCIDENT 3a: the earlier post\'s addition failed and waits for the owner; a new reply is still offered that post, queued blocked behind it, and goes in as an addition', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, the first reply.'), typed('c', 'Charlie, the second reply.'), typed('d', 'Delta, the third reply.')]);
  const other = pageOf(2, []);
  const b = boot(rig, [pg, other]); t.after(() => b.q.stop());
  await b.hubPress(pg.url, 'a'); await until(() => b.pub.book.mode === 'published', 'the first post');
  const post = b.earlier(pg.url, 'c').post;
  assert.ok(post, 'the first post can be added to');
  // the second reply, as an addition: its publish fails (the queue pauses, the thread is not marked published)
  rig.control({ publish_edit: 'fail' });
  const second = await b.hubPress(pg.url, 'c');
  assert.equal(second.asked.post, post);
  await until(() => b.q.view().state === 'paused_for_run', 'paused on the second reply');
  assert.equal(b.store.get(pg.url).threads.find(x => x.id === 'c').blyg_published, undefined);
  // THE BUG: not told it is busy (what the server's old rule said once the entry had failed), the plugin offers nothing
  const old = b.pub.earlierPublicOf({ page: b.store.get(pg.url), threadId: 'd', outside: 'refuse' });
  assert.ok(!(old && old.post), 'before the fix: nothing to add to, so a new post');
  // NOW: the failed entry holding the pause counts as busy, so the post is offered
  const e = b.earlier(pg.url, 'd');
  assert.equal(e && e.post, post);
  const third = await b.hubPress(pg.url, 'd');
  assert.ok(third.queued, 'queued behind the pause');
  assert.equal(b.entries().find(x => x.id === third.queued.id).kind, 'edit', 'an addition, not a new post');
  assert.equal(b.q.record.entries.find(x => x.id === third.queued.id).args.join, 'add');
  assert.equal(b.linkView(third.queued.id, { id: b.pub.book.run.id, mode: b.pub.book.mode }), 'blocked', 'the Hub is told it is blocked behind a paused post');
  await sleep(100);
  assert.equal(b.stateOf(third.queued.id), 'queued', 'waits with the pause');
  // the owner's Try again (as the Hub takes it): the second goes live, then the third is added to the same post
  rig.control({});
  const failedEntry = b.entries().find(x => x.paused_by);
  assert.equal(b.linkView(failedEntry.id, { id: b.pub.book.run.id, mode: b.pub.book.mode }), 'paused');
  assert.ok((await b.q.runAction({ entry: failedEntry.id, action: 'retry' })).ok);
  await until(() => b.stateOf(third.queued.id) === 'published', 'the third added', 20000);
  const all = notes(rig);
  assert.equal(all.length, 1, 'one post, never a separate new post');
  for (const w of ['Alpha, the first reply.', 'Charlie, the second reply.', 'Delta, the third reply.']) assert.ok(all[0].includes(w), w);
  assert.equal(b.entries().find(x => x.id === third.queued.id).result.version, 3);
});

test('INCIDENT 3b: the earlier post is a NEW post being published right now: the reply is queued as an addition to it and is made when that run ends', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, the first reply.'), typed('c', 'Charlie, the second reply.')]);
  const b = boot(rig, [pg]); t.after(() => b.q.stop());
  assert.equal(b.earlier(pg.url, 'c'), null, 'nothing published yet');
  rig.control({ apply: 'hold' });
  const first = await b.hubPress(pg.url, 'a');
  await until(() => b.pub.book.mode === 'applying', 'the first post is being published');
  const second = await b.hubPress(pg.url, 'c');
  assert.ok(second.asked && second.asked.post, 'offered the post being published');
  assert.deepEqual([second.queued.kind, b.q.record.entries.find(x => x.id === second.queued.id).args.join], ['edit', 'add']);
  assert.equal(b.q.record.entries.find(x => x.id === second.queued.id).args.post, b.pub.book.run.permalink.split('/').filter(Boolean).pop());
  rig.control({});
  await until(() => b.stateOf(second.queued.id) === 'published', 'the addition made', 20000);
  assert.equal(b.stateOf(first.queued ? first.queued.id : b.entries()[0].id), 'published');
  const all = notes(rig);
  assert.equal(all.length, 1, 'one post');
  assert.ok(all[0].includes('Alpha, the first reply.') && all[0].includes('Charlie, the second reply.'));
});

test('INCIDENT 3c: the earlier new post FAILS while the addition waits: the addition waits with the pause (never a new post), and goes in once the owner tries again', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, the first reply.'), typed('c', 'Charlie, the second reply.')]);
  const b = boot(rig, [pg]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold', publish: 'fail' });
  await b.hubPress(pg.url, 'a');
  await until(() => b.pub.book.mode === 'applying', 'applying');
  const second = await b.hubPress(pg.url, 'c');
  assert.equal(b.q.record.entries.find(x => x.id === second.queued.id).args.join, 'add');
  rig.control({ publish: 'fail' });
  await until(() => b.q.view().state === 'paused_for_run', 'paused on the first post');
  await sleep(150);
  assert.equal(b.stateOf(second.queued.id), 'queued', 'waits');
  assert.equal(notes(rig).length, 1, 'no second post was started');
  rig.control({});
  assert.ok((await b.q.runAction({ entry: b.entries().find(x => x.paused_by).id, action: 'retry' })).ok);
  await until(() => b.stateOf(second.queued.id) === 'published', 'added after the first went live', 20000);
  const all = notes(rig);
  assert.equal(all.length, 1);
  assert.ok(all[0].includes('Alpha, the first reply.') && all[0].includes('Charlie, the second reply.'));
});

test('an earlier post the page cannot take another comment into is not invented: no run, a published thread, or a stand-alone page gives the plugin\'s own answer', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, a reply.')]);
  const b = boot(rig, [pg]); t.after(() => b.q.stop());
  assert.equal(b.pub.earlierPublicOrPending({ page: pg, threadId: 'a', busy: true }), null, 'no run at all');
  rig.control({ apply: 'hold' });
  await b.hubPress(pg.url, 'a');
  await until(() => b.pub.book.mode === 'applying', 'applying');
  assert.equal(b.pub.earlierPublicOrPending({ page: b.store.get(pg.url), threadId: 'a', busy: true }), null, 'the thread being published is not its own earlier post');
  assert.equal(b.pub.earlierPublicOrPending({ page: { ...pg, url: 'https://other.example.test/x' }, threadId: 'a', busy: true }), null, 'another page');
  rig.control({});
  await until(() => b.pub.book.mode === 'published', 'done');
});
