// blyg-queue-verify.test.mjs — a publish that failed ONLY at the after-push check of the live site (the site's State: verify_failed)
// is run again by the queue itself, a bounded number of times, before the queue pauses; and the owner's choices on a paused post
// (Try again, Forget it) as the hub link takes them (queue.runAction), which reuse the run's own retry and forget.
//
//   node --test test/blyg-queue-verify.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import * as R from '../blyg-run.mjs';
import * as Q from '../blyg-queue.mjs';
import { makeRig, until, sleep, mine, FAKE } from './blyg-rig.mjs';

const EDIT = rig => Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '{changelog}']]));
const pageOf = (n, threads) => ({ url: `https://news.example.test/p${n}`, title: `Page ${n}`, threads });
const drawn = (id, text) => ({ id, quote: `A passage ${id}.`, msgs: [mine(text, { ts: `${id}-1`, channel: 'drawer' })] });
const text = (b, url, id, t) => { b.store.get(url).threads.find(x => x.id === id).msgs[0].text = t; };

function boot(rig, { pages = [], backoff = [30, 60, 90] } = {}) {
  const home = { ...rig.home, confirm: 'never', plan_guard: ['--only-note'], commands: { ...rig.home.commands, ...EDIT(rig) } };
  const store = new Map(pages.map(p => [p.url, p]));
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }),
    readPage: url => store.get(url), savePage: p => store.set(p.url, p), onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: url => store.get(url), confirmNow: () => 'never', log: () => {},
    broadcast: () => {}, fillCheckMs: 20, verifyCheckMs: 10, verifyBackoffMs: backoff });
  const press = (url, threadId, extra = {}) => q.press({ page: store.get(url), threadId, scope: 'one', shown: 'never', ...extra });
  return { pub, q, store, press, entries: () => q.view().entries, stateOf: id => q.view().entries.find(e => e.id === id).state };
}
const publishes = rig => rig.calls().filter(c => c.step === 'publish' || c.step === 'publish_edit').length;

test('the tables: reverifying is a named entry state with its own moves, and the failed run says which site state it ended at', () => {
  assert.ok(Q.ENTRY_STATES.includes('reverifying') && Q.OPEN_STATES.includes('reverifying'));
  assert.deepEqual(Q.ENTRY_MOVES.reverifying, ['running', 'reverifying', 'published', 'failed']);
  assert.ok(Q.ENTRY_MOVES.running.includes('reverifying'));
  assert.equal(Q.ENTRY_MOVES.queued.includes('reverifying'), false, 'only a run that failed can wait to be run again');
  assert.equal(Q.VERIFY_TRIES, 3);
  assert.ok(Q.VERIFY_BACKOFF_MS.reduce((a, b) => a + b, 0) <= 5 * 60 * 1000 + 1000, 'about five minutes in all');
  assert.equal(R.siteStateOf('x\nState: verify_failed\n'), 'verify_failed');
  assert.equal(R.siteStateOf('State: deploy_failed\nsome trailing text'), 'deploy_failed');
  assert.equal(R.siteStateOf('no state'), '');
});

test('INCIDENT 1: a live check that fails once is run again by the queue; the post is published, the thread marked, the queue never pauses', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pages = [1, 2].map(n => pageOf(n, [drawn(`t${n}`, `Post ${n} words.`)]));
  const b = boot(rig, { pages }); t.after(() => b.q.stop());
  rig.control({ publish: 'verify', verify_fails: 1 });
  const first = await b.press(pages[0].url, 't1');
  const second = await b.press(pages[1].url, 't2');
  assert.ok(first.ok && second.queued);
  await until(() => b.entries().find(e => e.run === first.view.id).state === 'reverifying', 'waiting to run the push again');
  const fe = b.entries().find(e => e.run === first.view.id);
  assert.deepEqual([fe.verify_tries, !!fe.retry_at, b.q.view().state], [0, true, 'running'], 'the queue is not paused');
  assert.equal(b.pub.book.run.site_state, 'verify_failed');
  await until(() => b.entries().every(e => e.state === 'published'), 'both published', 20000);
  assert.equal(rig.calls().filter(c => c.step === 'publish').length, 3, 'the first post\'s push ran twice, the second once');
  assert.equal(b.entries().find(e => e.run === first.view.id).verify_tries, 1);
  assert.ok(b.store.get(pages[0].url).threads[0].blyg_published, 'the thread is marked published');
  assert.equal(b.q.view().state, 'running');
});

test('INCIDENT 1, still failing: three more tries, each after its wait, then the entry fails and the queue pauses on that run (as before)', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pages = [1, 2].map(n => pageOf(n, [drawn(`t${n}`, `Post ${n} words.`)]));
  const b = boot(rig, { pages }); t.after(() => b.q.stop());
  rig.control({ publish: 'verify' });
  const first = await b.press(pages[0].url, 't1');
  const second = await b.press(pages[1].url, 't2');
  await until(() => b.q.view().state === 'paused_for_run', 'paused after the last try', 20000);
  assert.equal(publishes(rig), 1 + Q.VERIFY_TRIES, 'the push, then each bounded re-run');
  const fe = b.entries().find(e => e.run === first.view.id);
  assert.deepEqual([fe.state, fe.verify_tries, fe.paused_by, fe.failure.mode], ['failed', 3, true, 'failed_publish']);
  assert.equal(b.stateOf(second.queued.id), 'queued', 'nothing else started');
  // the owner's Try again (as the Hub takes it) after the site is fine: published, queue resumes
  rig.control({});
  const r = await b.q.runAction({ entry: fe.id, action: 'retry' });
  assert.ok(r.ok);
  await until(() => b.entries().every(e => e.state === 'published'), 'all out', 20000);
  assert.equal(b.q.view().state, 'running');
});

test('a run watched in the dialog (confirm always) is not re-run by the queue: its failure is the owner\'s to see', async t => {
  const rig = makeRig({ confirm: 'always' }); t.after(rig.done);
  const home = { ...rig.home, confirm: 'always', commands: { ...rig.home.commands, ...EDIT(rig) } };
  const p = pageOf(1, [drawn('t1', 'Post words.')]);
  const store = new Map([[p.url, p]]);
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }), readPage: u => store.get(u), savePage: x => store.set(x.url, x), onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: u => store.get(u), confirmNow: () => 'always', log: () => {}, broadcast: () => {}, verifyCheckMs: 10, verifyBackoffMs: [10] });
  t.after(() => q.stop());
  const first = await q.press({ page: p, threadId: 't1', scope: 'one', shown: 'always' });
  await until(() => pub.book.mode === 'planned', 'the dialog');
  rig.control({ publish: 'verify' });
  await pub.confirm({ id: first.view.id, token: pub.book.run.token });
  await until(() => q.view().state === 'paused_for_run', 'paused');
  await sleep(100);
  assert.equal(publishes(rig), 1, 'not run again');
  assert.equal(q.view().entries[0].state, 'failed');
});

test('a restart while an entry waits to run its push again: the wait goes on, the queue is not paused over it', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pages = [pageOf(1, [drawn('t1', 'Post words.')])];
  const a = boot(rig, { pages, backoff: [60_000] });
  rig.control({ publish: 'verify' });
  const first = await a.press(pages[0].url, 't1');
  await until(() => a.entries().find(e => e.run === first.view.id).state === 'reverifying', 'waiting');
  a.q.stop();
  rig.control({});
  const b = boot(rig, { pages: [...a.store.values()], backoff: [30] }); t.after(() => b.q.stop());
  assert.deepEqual([b.q.view().state, b.entries()[0].state], ['running', 'reverifying']);
  b.q.record.entries[0].retry_at = new Date(0).toISOString();
  await until(() => b.entries()[0].state === 'published', 'run again after the restart', 20000);
});

test('HUB CHOICES: Try again and Forget it act only on the post the queue is paused on, only as its run offers; Cancel stays the queue\'s own', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [drawn('x1', 'Part one of a post.')]);
  const other = pageOf(2, [drawn('y1', 'Another page.')]);
  const b = boot(rig, { pages: [pg, other] }); t.after(() => b.q.stop());
  await b.press(pg.url, 'x1'); await until(() => b.pub.book.mode === 'published', 'post');
  assert.deepEqual(await b.q.runAction({ entry: 'nope', action: 'retry' }), { ok: false, status: 404, error: 'That post is not in the queue any more.' });
  assert.equal((await b.q.runAction({ entry: b.entries()[0].id, action: 'abandon' })).status, 400, 'Start over is not a Hub choice');
  assert.equal((await b.q.runAction({ entry: b.entries()[0].id, action: 'retry' })).status, 409, 'not paused: nothing to try again');
  // a new VERSION whose publish failed: Forget is offered (the post may have gone out), Cancel on the entry waiting behind it
  rig.control({ publish_edit: 'fail' });
  text(b, pg.url, 'x1', 'Part one edited.');
  await b.press(pg.url, 'x1');
  await until(() => b.q.view().state === 'paused_for_run', 'paused');
  const waiting = await b.press(other.url, 'y1');
  assert.ok(waiting.queued && b.stateOf(waiting.queued.id) === 'queued');
  const failedEntry = b.entries().find(e => e.paused_by);
  assert.equal(failedEntry.state, 'failed');
  const c = b.q.cancel({ entry: waiting.queued.id });
  assert.ok(c.ok, 'a waiting entry is cancelled with the queue\'s own cancel');
  const f = await b.q.runAction({ entry: failedEntry.id, action: 'forget' });
  assert.ok(f.ok, 'forgotten: the run ends here, nothing is run on the site');
  assert.equal(b.pub.book.mode, 'abandoned');
  await until(() => b.q.view().state === 'running', 'the queue carries on');
  assert.equal(b.entries().find(e => e.id === failedEntry.id).paused_by, false);
});

test('HUB CHOICES: a failed NEW post offers only Try again from the Hub (Forget needs the computer)', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [drawn('x1', 'A new post.')]);
  const b = boot(rig, { pages: [pg] }); t.after(() => b.q.stop());
  rig.control({ publish: 'fail' });
  await b.press(pg.url, 'x1');
  await until(() => b.q.view().state === 'paused_for_run', 'paused');
  const e = b.entries().find(x => x.paused_by);
  const f = await b.q.runAction({ entry: e.id, action: 'forget' });
  assert.deepEqual([f.ok, f.status], [false, 409]);
  rig.control({});
  assert.ok((await b.q.runAction({ entry: e.id, action: 'retry' })).ok);
  await until(() => b.entries()[0].state === 'published', 'published', 20000);
  assert.equal(b.q.view().state, 'running');
});
