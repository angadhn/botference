// hub-link-paused.test.mjs — what the Hub is told when the publish queue is paused on a post that did not finish (state `paused`, with
// `paused.can`), a post waiting behind it (`blocked`), and the owner's choices from the Hub: `retry` and `forget` (the run's own, through
// blyg-queue runAction), `cancel` for a waiting one. The routes run in this process with stand-ins for the companion.
//
//   node --test test/hub-link-paused.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as L from '../hub-link.mjs';
import * as Q from '../blyg-queue.mjs';

const URL_X = 'https://blyg.example.com/t/x/';
const ORIGIN = 'https://blyg.example.com/';

async function linkWith({ can = ['retry', 'abandon', 'forget'] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubpaused-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'one-click' });
  L.writeLinkKey(dir, key);
  const pages = new Map([[URL_X, { url: URL_X, threads: [] }]]);
  const st = { entries: [], run: null, queueState: 'running', actions: [], cancels: [], can };
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000,
    bind: async () => ({ verdict: 'verified', url: URL_X, origin: ORIGIN, id: 'x', version: 1 }),
    fileReply: ({ comment }) => { const p = pages.get(URL_X); const id = `t${p.threads.length + 1}`; const ts = `2026-12-07T10:00:0${p.threads.length}.000Z`;
      p.threads.push({ id, via: 'hub-link', msgs: [{ ts, author: 'owner', provenance: 'owner-typed', channel: 'hub-link', text: comment }] }); return { url: URL_X, thread_id: id, ts }; },
    press: async a => { const id = `e${st.entries.length + 1}`; st.entries.push({ id, state: 'queued', page_url: URL_X, thread_id: a.thread_id, run: '' }); return { ok: true, queued: { id } }; },
    cancel: id => { st.cancels.push(id); const e = st.entries.find(x => x.id === id); if (e) e.state = 'cancelled'; return { ok: true }; },
    runAction: async a => { st.actions.push(a); return st.refuse ? { ok: false, status: 409, error: st.refuse } : { ok: true }; },
    queue: () => ({ state: st.queueState, entries: st.entries, run: st.run ? { ...st.run, can: st.can } : null }), readPage: u => pages.get(u) || null,
    earlier: () => [], earlierFor: () => null });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body,
      headers: { 'content-type': 'application/json', ...L.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const reply = (rid, extra = {}) => send('reply', { rid, post: { page: URL_X, origin: ORIGIN, id: 'x' }, quote: 'a passage of words here', comment: 'My reply.', intent: 'publish', ...extra });
  // the queue as the incident left it: the first reply's run failed after the push (paused on it), the second waits behind it
  const pause = () => { Object.assign(st.entries[0], { state: 'failed', run: 'r1', paused_by: true, failure: { step: 'publish', mode: 'failed_publish' } }); st.queueState = 'paused_for_run'; st.run = { id: 'r1', mode: 'failed_publish', confirm: 'never' }; };
  return { send, reply, st, pause, close: () => new Promise(r => srv.close(r)) };
}

test('the Hub is told `paused` for the post the queue waits on (with its choices) and `blocked` for the one behind it', async () => {
  const k = await linkWith();
  try {
    await k.reply('rid-pause-0001'); await k.reply('rid-pause-0002', { comment: 'The second.' });
    k.pause();
    const got = (await k.send('status', { rids: ['rid-pause-0001', 'rid-pause-0002'] })).json.replies;
    assert.deepEqual(got.map(g => g.state), ['paused', 'blocked']);
    assert.deepEqual(got[0].paused, { can: ['retry', 'forget'] });
    assert.ok(L.HUB_LINK_STATES.includes('paused') && L.HUB_LINK_STATES.includes('blocked'));
    assert.equal(got[1].paused, undefined);
    // a post that offers no Forget (a new post whose publish failed) is told only Try again
    k.st.can = ['retry', 'abandon'];
    assert.deepEqual((await k.send('status', { rids: ['rid-pause-0001'] })).json.replies[0].paused, { can: ['retry'] });
    // while its run is being tried again it is publishing, not paused
    k.st.run = { id: 'r1', mode: 'publishing', confirm: 'never' };
    assert.equal((await k.send('status', { rids: ['rid-pause-0001'] })).json.replies[0].state, 'publishing');
    // a queued post with the queue not paused is only queued
    k.st.queueState = 'running';
    assert.equal((await k.send('status', { rids: ['rid-pause-0002'] })).json.replies[0].state, 'queued');
  } finally { await k.close(); }
});

test('RETRY and FORGET reach the queue for that reply\'s entry only while it is the paused one; any other reply is answered as it is, nothing done', async () => {
  const k = await linkWith();
  try {
    await k.reply('rid-pause-0003'); await k.reply('rid-pause-0004', { comment: 'The second.' });
    assert.equal((await k.send('retry', { rid: 'rid-pause-0003' })).status, 409, 'not paused yet');
    k.pause();
    const behind = await k.send('retry', { rid: 'rid-pause-0004' });
    assert.deepEqual([behind.status, behind.json.error, behind.json.state], [409, 'not paused', 'blocked']);
    assert.deepEqual(k.st.actions, [], 'nothing was done for either');
    const r = await k.send('retry', { rid: 'rid-pause-0003' });
    assert.deepEqual([r.status, r.json.ok], [200, true]);
    const f = await k.send('forget', { rid: 'rid-pause-0003' });
    assert.equal(f.status, 200);
    assert.deepEqual(k.st.actions, [{ entry: 'e1', action: 'retry' }, { entry: 'e1', action: 'forget' }]);
    assert.equal((await k.send('retry', { rid: 'rid-nope-00001' })).status, 404);
    assert.equal((await k.send('forget', { rid: 'x' })).status, 400);
  } finally { await k.close(); }
});

test('a choice the queue refuses is said in its words and leaves the state as it is; CANCEL takes a blocked post out of the queue', async () => {
  const k = await linkWith();
  try {
    await k.reply('rid-pause-0005'); await k.reply('rid-pause-0006', { comment: 'The second.' });
    k.pause();
    k.st.refuse = 'This one can only be given up at your computer: open its steps there.';
    const r = await k.send('forget', { rid: 'rid-pause-0005' });
    assert.deepEqual([r.status, r.json.ok, r.json.say, r.json.state], [409, false, k.st.refuse, 'paused']);
    const c = await k.send('cancel', { rid: 'rid-pause-0006' });
    assert.deepEqual([c.status, c.json.state], [200, 'cancelled']);
    assert.deepEqual(k.st.cancels, ['e2']);
  } finally { await k.close(); }
});

test('hubChoicesOf: Try again is a failed step run again or an interrupted one carried on; Forget only when the run offers it; never Start over', () => {
  assert.deepEqual(Q.hubChoicesOf(['retry', 'abandon', 'forget']), ['retry', 'forget']);
  assert.deepEqual(Q.hubChoicesOf(['continue', 'abandon']), ['retry']);
  assert.deepEqual(Q.hubChoicesOf(['abandon']), []);
  assert.deepEqual(Q.hubChoicesOf(undefined), []);
  assert.deepEqual(Q.HUB_RUN_ACTIONS, ['retry', 'forget']);
});
