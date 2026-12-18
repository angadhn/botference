// hub-link-together.test.mjs — `publish-together` (hub-link.mjs): two or more saved drafts on the SAME post pressed into the queue as ONE
// post (one queue entry naming every draft's thread, the order sent kept), all or none; the answer carries each draft's view; a repeat
// presses nothing twice; a refusal leaves every draft saved; one the queue takes out (a draft gone) gives every draft back as saved; a
// failed or published post is the same answer for every draft; a Hub that never sends it publishes drafts one by one as before.
// The routes run in this process with stand-ins for the companion (the queue's own behaviour is tested in blyg-queue-chosen.test.mjs).
//
//   node --test test/hub-link-together.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as L from '../hub-link.mjs';

const ORIGIN = 'https://blyg.example.com/';
const pageOf = id => `https://blyg.example.com/t/${id}/`;

async function linkWith({ publish = 'one-click' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubtog-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish });
  L.writeLinkKey(dir, key);
  const pages = new Map();
  const state = { presses: [], entries: [], refuse: null, earlier: null };
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000,
    bind: async ({ post }) => { if (!pages.has(pageOf(post.id))) pages.set(pageOf(post.id), { url: pageOf(post.id), threads: [] }); return { verdict: 'verified', url: pageOf(post.id), origin: ORIGIN, id: post.id, version: 1 }; },
    fileReply: ({ bound, comment }) => { const p = pages.get(bound.url); const id = `t${[...pages.values()].reduce((n, x) => n + x.threads.length, 0) + 1}`; const ts = `2026-11-26T10:00:${String(p.threads.length).padStart(2, '0')}.000Z`;
      p.threads.push({ id, via: 'hub-link', msgs: [{ ts, author: 'owner', provenance: 'owner-typed', channel: 'hub-link', text: comment }] }); return { url: bound.url, thread_id: id, ts }; },
    press: async a => { state.presses.push(a); if (state.refuse) return state.refuse;
      const id = `e${state.presses.length}`; state.entries.push({ id, state: 'queued', page_url: a.url, thread_id: a.thread_id, ...(a.thread_ids ? { thread_ids: a.thread_ids } : {}) }); return { ok: true, queued: { id } }; },
    cancel: id => { const e = state.entries.find(x => x.id === id); if (e) e.state = 'cancelled'; return { ok: true }; }, queue: () => ({ entries: state.entries, run: null }), readPage: u => pages.get(u) || null,
    earlier: () => [], earlierFor: () => state.earlier });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...L.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const draft = (rid, post = 'x', extra = {}) => send('reply', { rid, post: { page: pageOf(post), origin: ORIGIN, id: post }, quote: `a passage of words here ${rid}`, comment: `Comment ${rid}.`, intent: 'draft', ...extra });
  const together = (rids, extra = {}) => send('publish-together', { rids, ...extra });
  const states = async rids => (await send('status', { rids })).json.replies.map(v => v.state);
  const entry = (n = 0) => state.entries[n];
  return { send, draft, together, states, state, pages, entry, port: srv.address().port, close: () => new Promise(r => srv.close(r)) };
}
const R = n => `rid-tog-${String(n).padStart(6, '0')}`;

test('TWO DRAFTS on one post: ONE press naming both threads in the order sent; both records pressed into the one entry; the answer has both views', async t => {
  const k = await linkWith(); t.after(k.close);
  for (const n of [1, 2]) assert.equal((await k.draft(R(n))).json.state, 'saved');
  const r = await k.together([R(2), R(1)]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(k.state.presses.length, 1, 'one press, not two');
  assert.deepEqual(k.state.presses[0].thread_ids, ['t2', 't1'], 'in the order sent');
  assert.equal(k.state.presses[0].thread_id, 't2');
  assert.deepEqual(r.json.together.map(v => [v.rid, v.state]), [[R(2), 'queued'], [R(1), 'queued']]);
  assert.deepEqual(await k.states([R(1), R(2)]), ['queued', 'queued']);
  assert.equal(k.state.entries.length, 1);
});

test('THREE DRAFTS: one press; each draft is told the same entry\'s state afterwards (running, published at one address)', async t => {
  const k = await linkWith(); t.after(k.close);
  for (const n of [1, 2, 3]) await k.draft(R(n));
  assert.equal((await k.together([R(1), R(2), R(3)])).status, 200);
  assert.equal(k.state.presses.length, 1);
  k.entry().state = 'running';
  assert.deepEqual(await k.states([R(1), R(2), R(3)]), ['publishing', 'publishing', 'publishing']);
  k.entry().state = 'published'; k.entry().result = { address: 'https://me.example.com/b/01abc/', version: 1 };
  const s = (await k.send('status', { rids: [R(1), R(2), R(3)] })).json.replies;
  assert.deepEqual(s.map(v => [v.state, v.address]), Array(3).fill(['published', 'https://me.example.com/b/01abc/']));
});

test('A DRAFT ON ANOTHER POST in the list: refused, nothing pressed, every draft still saved', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1), 'x'); await k.draft(R(2), 'x'); await k.draft(R(3), 'y');
  const r = await k.together([R(1), R(3)]);
  assert.deepEqual([r.status, r.json.reason], [409, 'not-stackable']);
  assert.equal(k.state.presses.length, 0);
  assert.deepEqual(await k.states([R(1), R(2), R(3)]), ['saved', 'saved', 'saved']);
  assert.equal((await k.together([R(1), R(2)])).status, 200, 'the two on one post go');
  assert.equal(k.state.presses.length, 1);
  assert.deepEqual(await k.states([R(3)]), ['saved'], 'the one on the other post was left out');
});

test('THE REQUEST\'S SHAPE: one rid, a rid twice, an unknown rid, no list; an addition in the list', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2)); await k.draft(R(3), 'x', { add_to: '01knowntheearlierpostid0' });
  assert.equal((await k.together([R(1)])).status, 400, 'one draft is the plain Publish');
  assert.equal((await k.together([R(1), R(1)])).status, 400);
  assert.equal((await k.together('nope')).status, 400);
  assert.equal((await k.together([R(1), R(99)])).status, 404);
  assert.deepEqual([(await k.together([R(1), R(3)])).json.reason], ['not-stackable']);
  assert.equal(k.state.presses.length, 0);
});

test('EXACTLY ONCE: the same request sent again (its answer was lost) answers `repeated` and presses nothing more', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  await k.together([R(1), R(2)]);
  const again = await k.together([R(1), R(2)]);
  assert.deepEqual([again.status, again.json.repeated], [200, true]);
  assert.equal(k.state.presses.length, 1);
  assert.equal((await k.together([R(2), R(1)])).json.repeated, true, 'in any order');
});

test('A REFUSAL BY THE QUEUE leaves EVERY draft a saved draft with the reason; a draft gone from the page is refused first, without asking the queue', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  k.state.refuse = { ok: false, status: 409, error: 'One of the drafts for this post was changed or deleted on your computer, so none of them was published. They are all still drafts.', cancelled_for: 'chosen-changed' };
  const r = await k.together([R(1), R(2)]);
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.together.map(v => [v.state, v.press && v.press.refused]), [['saved', 'stack-changed'], ['saved', 'stack-changed']]);
  assert.match(r.json.together[0].press.say, /none of them was published/);
  // a thread deleted on the computer: refused before the queue is asked
  k.state.refuse = null;
  k.pages.get(pageOf('x')).threads.pop();
  const gone = await k.together([R(1), R(2)]);
  assert.deepEqual([gone.status, gone.json.reason], [409, 'stack-changed']);
  assert.equal(k.state.presses.length, 1, 'the queue was asked only once (the refused one)');
  assert.equal((await k.states([R(1)]))[0], 'saved');
});

test('DRAFTS-ONLY: the setting refuses the press for every draft, none is pressed', async t => {
  const k = await linkWith({ publish: 'drafts-only' }); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  const r = await k.together([R(1), R(2)]);
  assert.deepEqual(r.json.together.map(v => [v.state, v.press.refused]), [['saved', 'drafts-only'], ['saved', 'drafts-only']]);
  assert.equal(k.state.presses.length, 0);
});

test('THE QUEUE TOOK THE POST OUT (a draft was gone when its turn came): every draft goes back to saved, said why, and can be pressed again', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  await k.together([R(1), R(2)]);
  Object.assign(k.entry(), { state: 'cancelled', cancelled_for: 'chosen-changed' });
  const s = (await k.send('status', { rids: [R(1), R(2)] })).json.replies;
  assert.deepEqual(s.map(v => [v.state, v.press.refused]), [['saved', 'stack-changed'], ['saved', 'stack-changed']]);
  k.state.entries.length = 0;
  assert.equal((await k.together([R(1), R(2)])).status, 200);
  assert.equal(k.state.presses.length, 2, 'pressed again');
});

test('A FAILED POST: every draft is told the same failure; none published', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2)); await k.draft(R(3));
  await k.together([R(1), R(2), R(3)]);
  Object.assign(k.entry(), { state: 'failed', failure: { say: 'Your site could not be reached.' } });
  const s = (await k.send('status', { rids: [R(1), R(2), R(3)] })).json.replies;
  assert.deepEqual(s.map(v => [v.state, v.say]), Array(3).fill(['failed', 'Your site could not be reached.']));
});

test('A DRAFT PRESSED ALONE IN THE DRAWER, or already waiting, is never pressed again with the others', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  k.state.entries.push({ id: 'drawer', state: 'queued', page_url: pageOf('x'), thread_id: 't2' });
  const r = await k.together([R(1), R(2)]);
  assert.equal(r.status, 409);
  assert.equal(k.state.presses.length, 0);
});

test('AN OLDER HUB that never sends it: each draft is published on its own with the plain `publish`, exactly as before', async t => {
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  assert.equal((await k.send('publish', { rid: R(1) })).json.state, 'queued');
  assert.equal((await k.send('publish', { rid: R(2) })).json.state, 'queued');
  assert.equal(k.state.presses.length, 2);
  assert.ok(k.state.presses.every(p => p.thread_ids === undefined), 'no list');
  assert.equal(k.state.entries.length, 2);
});

test('THE ROUTE IS SIGNED and in the one table: an unsigned request is refused like any other, and presses nothing', async t => {
  assert.equal(L.HUB_LINK_ROUTES['publish-together'].path, '/hub-link/publish-together');
  const k = await linkWith(); t.after(k.close);
  await k.draft(R(1)); await k.draft(R(2));
  const r = await fetch(`http://127.0.0.1:${k.port}/hub-link/publish-together`, { method: 'POST', body: JSON.stringify({ rids: [R(1), R(2)] }), headers: { 'content-type': 'application/json' } });
  assert.equal(r.status, 401);
  assert.equal(k.state.presses.length, 0);
});

test('A DRAFT SENT WITH PUBLISH whose press was refused (the queue full, say) is a saved draft like any other: it can be stacked, as its own Publish can', async t => {
  const k = await linkWith(); t.after(k.close);
  k.state.refuse = { ok: false, status: 409, error: 'The queue is full.' };
  const a = await k.draft(R(1), 'x', { intent: 'publish' });
  assert.equal(a.json.state, 'saved', JSON.stringify(a.json));
  await k.draft(R(2));
  k.state.refuse = null;
  const r = await k.together([R(1), R(2)]);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.deepEqual(k.state.presses.at(-1).thread_ids, ['t1', 't2']);
  assert.deepEqual(await k.states([R(1), R(2)]), ['queued', 'queued']);
});

test('CANCEL on ONE draft of a waiting post cancels the whole post: every draft is a saved draft again, and each is told so in words; the post can be pressed again', async t => {
  const k = await linkWith(); t.after(k.close);
  for (const n of [1, 2, 3]) await k.draft(R(n));
  assert.equal((await k.together([R(1), R(2), R(3)])).status, 200);
  const c = await k.send('cancel', { rid: R(2) });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.state, 'saved');
  assert.match(c.json.press.say, /all back as drafts/);
  const s = (await k.send('status', { rids: [R(1), R(2), R(3)] })).json.replies;
  assert.deepEqual(s.map(v => [v.state, v.press && v.press.refused]), Array(3).fill(['saved', 'stack-cancelled']));
  assert.equal((await k.together([R(1), R(2), R(3)])).status, 200, 'pressed again');
});
