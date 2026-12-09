// hub-link-add.test.mjs — "Add to my earlier reply" from the Hub (hub-link.mjs): `earlier {post}` (what can be added to), `reply
// {…, add_to}`, a press through the plugin's own add-to-earlier path (join 'add', the post and its version), a refusal when the
// earlier post cannot take it (the reply stays a draft; `publish {rid, as:'new'}` publishes it as a new post), exactly once by rid,
// and the view saying where it goes. The routes run in this process with stand-ins for the companion.
//
//   node --test test/hub-link-add.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import * as L from '../hub-link.mjs';

const URL_X = 'https://blyg.example.com/t/x/';
const ORIGIN = 'https://blyg.example.com/';
const EARLIER = { post: '01knowntheearlierpostid0', address: 'https://me.example.com/b/01knowntheearlierpostid0/', permalink: '/b/01knowntheearlierpostid0/', title: 'My earlier reply about the river', version: 2, date: '2026-11-25T09:00:00Z' };

async function linkWith({ earlier = EARLIER } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubadd-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'one-click' });
  L.writeLinkKey(dir, key);
  const pages = new Map([[URL_X, { url: URL_X, threads: [] }]]);
  const state = { earlier, presses: [], entries: [] };
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000,
    bind: async () => ({ verdict: 'verified', url: URL_X, origin: ORIGIN, id: 'x', version: 1 }),
    fileReply: ({ comment }) => { const p = pages.get(URL_X); const id = `t${p.threads.length + 1}`; const ts = `2026-11-26T10:00:0${p.threads.length}.000Z`;
      p.threads.push({ id, via: 'hub-link', msgs: [{ ts, author: 'owner', provenance: 'owner-typed', channel: 'hub-link', text: comment }] }); return { url: URL_X, thread_id: id, ts }; },
    press: async a => { state.presses.push(a); const id = `e${state.presses.length}`; state.entries.push({ id, state: 'queued', page_url: URL_X, thread_id: a.thread_id }); return { ok: true, queued: { id } }; },
    cancel: () => ({ ok: true }), queue: () => ({ entries: state.entries, run: null }), readPage: u => pages.get(u) || null,
    // the plugin's own add-to-earlier answer, for a page (no comment yet) or for one of its threads
    earlier: ({ page, origin, id }) => (page === URL_X && origin === ORIGIN && id === 'x' && state.earlier && state.earlier.post ? [state.earlier] : []),
    earlierFor: () => state.earlier });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body,
      headers: { 'content-type': 'application/json', ...L.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const reply = (rid, extra = {}) => send('reply', { rid, post: { page: URL_X, origin: ORIGIN, id: 'x' }, quote: 'a passage of words here', comment: 'An addition.', intent: 'publish', ...extra });
  return { send, reply, state, pages, close: () => new Promise(r => srv.close(r)) };
}

test('EARLIER: the post the owner can add to, for that blyg post only: id, address, title, date, version; nothing else', async () => {
  const k = await linkWith();
  try {
    const r = await k.send('earlier', { post: { page: URL_X, origin: ORIGIN, id: 'x' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, earlier: [{ id: EARLIER.post, address: EARLIER.address, permalink: EARLIER.permalink, title: EARLIER.title, date: EARLIER.date, version: 2 }] });
    assert.deepEqual((await k.send('earlier', { post: { page: URL_X, origin: ORIGIN, id: 'y' } })).json.earlier, [], 'another post: nothing');
    assert.equal((await k.send('earlier', { post: { page: URL_X } })).status, 400);
  } finally { await k.close(); }
});

test('REPLY with add_to: pressed through the add-to-earlier path (join add, that post, its version); the view says where it goes', async () => {
  const k = await linkWith();
  try {
    const r = await k.reply('rid-add-000001', { add_to: EARLIER.post });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(k.state.presses.map(p => [p.join, p.post, p.postVersion]), [['add', EARLIER.post, 2]]);
    assert.deepEqual(r.json.adds_to, { id: EARLIER.post, title: EARLIER.title, address: EARLIER.address, state: 'ready' });
    const s = (await k.send('status', { rids: ['rid-add-000001'], text: true })).json.replies[0];
    assert.equal(s.adds_to.id, EARLIER.post, 'the read-back says which post it goes into');
  } finally { await k.close(); }
});

test('EXACTLY ONCE: the same addition sent three times, and published twice more, is pressed once', async () => {
  const k = await linkWith();
  try {
    for (let i = 0; i < 3; i++) assert.equal((await k.reply('rid-add-000002', { add_to: EARLIER.post })).status, 200);
    for (let i = 0; i < 2; i++) await k.send('publish', { rid: 'rid-add-000002' });
    assert.equal(k.state.presses.length, 1);
  } finally { await k.close(); }
});

test('CANNOT ADD: the earlier post is no longer that one → nothing pressed, the reply stays saved with a named reason; publish as new presses a new post', async () => {
  const k = await linkWith();
  try {
    k.state.earlier = { ...EARLIER, post: '01someotherpostidentifie' };
    const r = await k.reply('rid-add-000003', { add_to: EARLIER.post });
    assert.deepEqual([r.json.state, r.json.press.refused, r.json.press.say], ['saved', 'cannot-add', L.HUB_LINK_SAY['cannot-add']]);
    assert.deepEqual(r.json.adds_to.state, 'cannot-add');
    assert.equal(k.state.presses.length, 0);
    assert.equal((await k.send('publish', { rid: 'rid-add-000003' })).json.press.refused, 'cannot-add', 'again: still refused');
    const n = await k.send('publish', { rid: 'rid-add-000003', as: 'new' });
    assert.equal(n.status, 200);
    assert.deepEqual(k.state.presses.map(p => p.join || ''), [''], 'a new post');
    assert.equal((await k.send('publish', { rid: 'rid-add-000004', as: 'sideways' })).status, 400);
    k.state.earlier = null;
    const gone = await k.reply('rid-add-000005', { add_to: EARLIER.post });
    assert.equal(gone.json.press.refused, 'cannot-add', 'no earlier post at all');
    assert.equal((await k.reply('rid-add-000006', { add_to: '../../etc' })).status, 400, 'not an id');
  } finally { await k.close(); }
});

test('the day limit counts an addition as one publish', async () => {
  const k = await linkWith();
  try {
    for (let i = 0; i < 11; i++) await k.reply(`rid-addday-${String(i).padStart(4, '0')}`, { add_to: EARLIER.post });
    assert.equal(k.state.presses.length, 10);
  } finally { await k.close(); }
});

test('D1 AN ADDITION THE QUEUE COULD NOT MAKE goes back to a saved draft (never failed): cannot-add with the Hub\'s sentence, its day slot given back; publish as new works', async () => {
  const k = await linkWith();
  try {
    const r = await k.reply('rid-addback-001', { add_to: EARLIER.post });
    assert.equal(r.json.state, 'queued');
    // when its turn came the earlier post could no longer take it: the queue took the entry out, saying why
    Object.assign(k.state.entries[0], { state: 'cancelled', cancelled_for: 'cannot-add' });
    k.state.earlier = { ...EARLIER, post: '01anotherpostsincethenxx' };
    const v = (await k.send('status', { rids: ['rid-addback-001'] })).json.replies[0];
    assert.deepEqual([v.state, v.press.refused, v.press.say], ['saved', 'cannot-add-changed', 'Your earlier reply changed, so this was not added. Publish it as a new post, or discard it.']);
    const n = await k.send('publish', { rid: 'rid-addback-001', as: 'new' });
    assert.equal(n.status, 200);
    assert.deepEqual(k.state.presses.map(p => p.join || 'new'), ['add', 'new']);
    // (an entry the owner cancelled is still just cancelled)
    k.state.earlier = EARLIER;
    await k.reply('rid-addback-002', { add_to: EARLIER.post });
    k.state.entries[2].state = 'cancelled';
    assert.equal((await k.send('status', { rids: ['rid-addback-002'] })).json.replies[0].state, 'cancelled');
  } finally { await k.close(); }
});

test('D2 AN EARLIER POST EDITED BY HAND: cannot-add with a sentence saying so', async () => {
  const k = await linkWith({ earlier: { refused: 'outside' } });
  try {
    const r = await k.reply('rid-addout-0001', { add_to: EARLIER.post });
    assert.deepEqual([r.json.state, r.json.press.refused], ['saved', 'cannot-add-outside']);
    assert.match(r.json.press.say, /edited by hand/);
    assert.deepEqual((await k.send('earlier', { post: { page: URL_X, origin: ORIGIN, id: 'x' } })).json.earlier, [], 'not offered');
  } finally { await k.close(); }
});

test('D5 A STALE cannot-add is cleared when the earlier post can take additions again', async () => {
  const k = await linkWith({ earlier: null });
  try {
    const r = await k.reply('rid-addstale-01', { add_to: EARLIER.post });
    assert.equal(r.json.press.refused, 'cannot-add');
    k.state.earlier = EARLIER;
    const v = (await k.send('status', { rids: ['rid-addstale-01'] })).json.replies[0];
    assert.deepEqual([v.state, v.press, v.adds_to.state], ['saved', undefined, 'ready']);
  } finally { await k.close(); }
});

// ---- the post's prompts, chosen in the Hub (`prompts` on a request that presses: one of blyg-note PROMPT_MODES, or absent) ----
const TK = 'Mine.\n/tk-codex say it in one line';
test('PROMPTS on publish: `shown` is pressed as shown and said back; no choice presses none (an older Hub: locked for a new post)', async () => {
  const k = await linkWith({ earlier: null });
  try {
    await k.reply('rid-prompt-00001', { intent: 'draft', comment: TK });
    const p = await k.send('publish', { rid: 'rid-prompt-00001', prompts: 'shown' });
    assert.equal(p.status, 200, JSON.stringify(p.json));
    assert.equal(k.state.presses[0].prompts, 'shown');
    assert.equal(p.json.prompts, 'shown', 'the view says the choice back');
    const rep = await k.send('publish', { rid: 'rid-prompt-00001' });
    assert.deepEqual([rep.json.repeated, rep.json.prompts, k.state.presses.length], [true, 'shown', 1], 'pressed already: a later Publish now changes nothing, and is told which choice won');
    assert.equal((await k.send('status', { rids: ['rid-prompt-00001'] })).json.replies[0].prompts, 'shown');
    // as an older Hub sends it: no field at all
    await k.reply('rid-prompt-00002', { intent: 'draft' });
    const q = await k.send('publish', { rid: 'rid-prompt-00002' });
    assert.equal(q.status, 200);
    assert.ok(!('prompts' in k.state.presses[1]), 'no choice is pressed');
    assert.ok(!('prompts' in q.json));
  } finally { await k.close(); }
});

test('PROMPTS on reply: carried by the press; with intent draft it is kept in the record and said back (the preview\'s line starts from it)', async () => {
  const k = await linkWith({ earlier: null });
  try {
    const r = await k.reply('rid-prompt-00003', { prompts: 'shown', comment: TK });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(k.state.presses[0].prompts, 'shown');
    const again = await k.reply('rid-prompt-00003', { prompts: 'shown', comment: TK });
    assert.deepEqual([again.json.repeated, k.state.presses.length], [true, 1], 'sent again: pressed once');
    const d = await k.reply('rid-prompt-00004', { intent: 'draft', prompts: 'shown', comment: TK });
    assert.equal(d.status, 200, JSON.stringify(d.json));
    assert.deepEqual([d.json.state, d.json.prompts], ['saved', 'shown']);
    assert.equal(k.state.presses.length, 1, 'a draft presses nothing');
    assert.equal((await k.send('status', { rids: ['rid-prompt-00004'] })).json.replies[0].prompts, 'shown');
    // (a draft of plain words cannot be shown: refused, nothing filed)
    const plain = await k.reply('rid-prompt-00009', { intent: 'draft', prompts: 'shown', comment: 'No agent here.' });
    assert.deepEqual([plain.status, plain.json.error], [400, L.PROMPTS_NEED_AGENT_SAY]);
    assert.equal(k.pages.get(URL_X).threads.length, 2, 'nothing filed for the refused one');
  } finally { await k.close(); }
});

test('PROMPTS REFUSED when it is anything but a named mode: nothing filed, nothing pressed, the draft stays saved', async () => {
  const k = await linkWith({ earlier: null });
  try {
    await k.reply('rid-prompt-00005', { intent: 'draft', comment: TK });
    for (const bad of ['yes', true, 1, '', 'Shown', 'public', null, ['shown'], { mode: 'shown' }]) {
      const p = await k.send('publish', { rid: 'rid-prompt-00005', prompts: bad });
      assert.equal(p.status, 400, JSON.stringify(bad));
      assert.match(p.json.error, /prompts must be one of locked, shown/);
      const r = await k.reply(`rid-prompt-bad-${String(k.pages.get(URL_X).threads.length).padStart(3, '0')}`, { prompts: bad });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
    assert.equal(k.state.presses.length, 0);
    assert.equal(k.pages.get(URL_X).threads.length, 1);
    assert.equal((await k.send('status', { rids: ['rid-prompt-00005'] })).json.replies[0].state, 'saved');
  } finally { await k.close(); }
});

test('PROMPTS and ADD TO MY EARLIER REPLY: with prompt presses the addition as shown; Publish now presses no choice, so the post keeps its own', async () => {
  const k = await linkWith();
  try {
    await k.reply('rid-prompt-00006', { intent: 'draft', add_to: EARLIER.post, comment: TK });
    await k.send('publish', { rid: 'rid-prompt-00006', prompts: 'shown' });
    assert.deepEqual([k.state.presses[0].join, k.state.presses[0].post, k.state.presses[0].prompts], ['add', EARLIER.post, 'shown']);
    await k.reply('rid-prompt-00007', { intent: 'draft', add_to: EARLIER.post, comment: TK });
    await k.send('publish', { rid: 'rid-prompt-00007' });
    assert.equal(k.state.presses[1].join, 'add');
    assert.ok(!('prompts' in k.state.presses[1]), 'no choice: blyg-run startEdit keeps the choice the post has');
  } finally { await k.close(); }
});

test('PROMPTS: a record keeps the choice it was last given (a refused press included); a press that carries none presses the record\'s', async () => {
  const k = await linkWith();
  try {
    k.state.earlier = { ...EARLIER, post: '01someotherpostidentifie' };
    await k.reply('rid-prompt-00008', { intent: 'draft', add_to: EARLIER.post, comment: TK });
    const refused = await k.send('publish', { rid: 'rid-prompt-00008', prompts: 'shown' });
    assert.equal(refused.json.press.refused, 'cannot-add');
    assert.equal(refused.json.prompts, 'shown', 'the record has the choice it was given, while the reply is still saved');
    assert.equal(k.state.presses.length, 0);
    await k.send('publish', { rid: 'rid-prompt-00008', as: 'new' });
    assert.equal(k.state.presses.length, 1);
    assert.equal(k.state.presses[0].prompts, 'shown', 'no choice sent: the record\'s own, set by the preview\'s line');
    // another choice sent replaces it
    await k.reply('rid-prompt-00010', { intent: 'draft', prompts: 'shown', comment: TK });
    await k.send('publish', { rid: 'rid-prompt-00010', prompts: 'locked' });
    assert.equal(k.state.presses[1].prompts, 'locked');
  } finally { await k.close(); }
});

test('PROMPTS shown NEEDS AN AGENT PASSAGE in the reply itself: a forged shown on plain words is refused, for a new post and for an addition; nothing filed or pressed', async () => {
  const k = await linkWith();
  try {
    // a reply pressed at once: refused before it is filed
    for (const extra of [{}, { add_to: EARLIER.post }]) {
      const r = await k.reply(`rid-forged-${extra.add_to ? 'add' : 'new'}-01`, { prompts: 'shown', ...extra });
      assert.deepEqual([r.status, r.json.error], [400, L.PROMPTS_NEED_AGENT_SAY]);
    }
    assert.equal(k.pages.get(URL_X).threads.length, 0, 'nothing filed');
    // a saved draft of plain words: its publish with shown is refused, the draft stays, and the plain publish still works
    for (const [rid, extra] of [['rid-forged-new-02', {}], ['rid-forged-add-02', { add_to: EARLIER.post }]]) {
      await k.reply(rid, { intent: 'draft', ...extra });
      const p = await k.send('publish', { rid, prompts: 'shown' });
      assert.deepEqual([p.status, p.json.error, p.json.state], [400, L.PROMPTS_NEED_AGENT_SAY, 'saved'], rid);
    }
    assert.equal(k.state.presses.length, 0, 'nothing pressed');
    assert.equal((await k.send('publish', { rid: 'rid-forged-add-02' })).status, 200);
    assert.deepEqual(k.state.presses.map(p => [p.join, 'prompts' in p]), [['add', false]], 'the addition goes out with no choice: the earlier post keeps its own');
    // a passage the owner took out on the computer is not one (the gap list, without the removed)
    await k.reply('rid-forged-gone-1', { intent: 'draft', comment: TK });
    const m = k.pages.get(URL_X).threads.at(-1).msgs[0];
    m.gaps = [{ id: 'g1', mode: 'removed', instruction: 'say it in one line' }];
    assert.equal((await k.send('publish', { rid: 'rid-forged-gone-1', prompts: 'shown' })).status, 400);
    m.gaps = [{ id: 'g1', mode: 'filled-by-agent', instruction: 'say it in one line', text: 'x' }];
    assert.equal((await k.send('publish', { rid: 'rid-forged-gone-1', prompts: 'shown' })).status, 200);
    assert.equal(k.state.presses.at(-1).prompts, 'shown');
  } finally { await k.close(); }
});
