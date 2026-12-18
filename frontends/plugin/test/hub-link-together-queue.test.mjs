// hub-link-together-queue.test.mjs — a post of several drafts SET ASIDE FOR A LOOK (an earlier post from the same page failed, so the queue parks
// it: needs_look / earlier-failed) is told to the Hub as awaiting_look with how many drafts are in it; the Hub's Cancel (the hub-link route
// `cancel`) takes the whole post out of the real queue, every draft is a saved draft again, and the same drafts can be pressed together once
// more and publish as one post. The hub-link routes run over the REAL queue and runner (the fake command set, a throwaway git tree); no network.
//
//   node --test test/hub-link-together-queue.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as L from '../hub-link.mjs';
import * as R from '../blyg-run.mjs';
import * as Q from '../blyg-queue.mjs';
import { makeRig, until, mine } from './blyg-rig.mjs';

const ORIGIN = 'https://blyg.example.com/';
const URL_ = 'https://blyg.example.com/t/aaaa/';

test('A STACK SET ASIDE FOR A LOOK: awaiting_look with its size; cancelled from the Hub it is out of the queue, every draft saved again; pressed again it publishes as one post', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const home = { ...rig.home, confirm: 'never', plan_guard: ['--only-note'] };
  const store = new Map([[URL_, { url: URL_, title: 'A made-up post', threads: [] }]]);
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }),
    readPage: u => store.get(u), savePage: p => store.set(p.url, p), onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: u => store.get(u), confirmNow: () => home.confirm, log: () => {}, broadcast: () => {}, fillCheckMs: 20 });
  t.after(() => q.stop());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubtogq-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'one-click' });
  L.writeLinkKey(dir, key);
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000,
    bind: async ({ post }) => ({ verdict: 'verified', url: URL_, origin: ORIGIN, id: post.id, version: 1 }),
    fileReply: ({ bound, comment }) => { const p = store.get(bound.url); const n = p.threads.length + 1; const ts = `2026-11-26T10:00:${String(n).padStart(2, '0')}.000Z`;
      p.threads.push({ id: `t${n}`, via: 'hub-link', quote: `a passage of words number ${n}`, msgs: [mine(comment, { ts, channel: 'hub-link' })] }); return { url: bound.url, thread_id: `t${n}`, ts }; },
    press: a => { const page = store.get(a.url); return q.press({ page, threadId: a.thread_id, scope: (a.thread_ids || []).length ? 'chosen' : 'one', threadIds: a.thread_ids || [], shown: 'never', by: 'hub-link', join: a.join || '', post: a.post || '', postVersion: a.postVersion || '', prompts: a.prompts || '' }); },
    cancel: entry => q.cancel({ entry }), queue: () => q.view(), readPage: u => store.get(u) || null, earlier: () => [], earlierFor: () => null });
  const srv = http.createServer((rq, rs) => link.handle(rq, rs, rq.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...L.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const reply = (rid, intent) => send('reply', { rid, post: { page: URL_, origin: ORIGIN, id: 'aaaa' }, quote: `a passage of words number ${rid.slice(-1)}`, comment: `Comment ${rid}.`, intent });
  const states = async rids => (await send('status', { rids })).json.replies.map(v => v.state);
  // the earlier post of the page: held, then failed, so the stack pressed behind it is set aside
  rig.control({ plan: 'hold' });
  assert.ok((await reply('rid-lk-000001', 'publish')).json.ok);
  for (const n of [2, 3]) await reply(`rid-lk-00000${n}`, 'draft');
  const rids = ['rid-lk-000002', 'rid-lk-000003'];
  assert.equal((await send('publish-together', { rids })).status, 200);
  rig.control({ plan: 'fail' });
  await until(async () => (await states(['rid-lk-000001']))[0] === 'failed', 'the earlier post failed', 20000);
  await until(async () => (await states(rids)).every(s => s === 'awaiting_look'), 'set aside for a look', 20000);
  const seen = (await send('status', { rids })).json.replies;
  assert.deepEqual(seen.map(v => v.together), [2, 2], 'each draft is told how many are in the post');
  // cancelled from the Hub, through one draft: the whole post is out of the queue
  const c = await send('cancel', { rid: rids[1] });
  assert.equal(c.status, 200, JSON.stringify(c.json));
  assert.equal(c.json.state, 'saved');
  assert.match(c.json.press.say, /all back as drafts/);
  assert.deepEqual(await states(rids), ['saved', 'saved']);
  assert.equal(q.view().entries.filter(e => e.thread_ids && e.state === 'cancelled').length, 1);
  assert.ok(store.get(URL_).threads.every(x => !x.blyg_published), 'nothing was published');
  // and they can be put together again, and go out as one post
  rig.control({});
  assert.equal((await send('publish-together', { rids })).status, 200);
  await until(async () => (await states(rids)).every(s => s === 'published'), 'published', 30000);
  const addr = (await send('status', { rids })).json.replies.map(v => v.address);
  assert.ok(addr[0] && addr[0] === addr[1], 'one address');
});
