import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';
import { reorderThreads, addThread, orderThreadsOf, threadOrderOf, setThreadOrder, THREAD_ORDERS } from '../store.mjs';
const { test, tmp, startServer, cleanup, passed, failures } = createHarness({ server: fileURLToPath(new URL('../server.mjs', import.meta.url)), tag: 'thread-order' });
await test('reordering preserves thread objects and rejects stale, duplicate or missing ids without mutation', () => {
  const a={id:'a',msgs:[{text:'first'}],blyg_published:{version:2}},b={id:'b',msgs:[{text:'second'}]};
  const p={threads:[a,b]};
  assert.equal(reorderThreads(p,['b','a'],['a','b']),true);
  assert.equal(p.threads[1],a); assert.equal(p.threads[0],b);
  for(const [ids,expected] of [[['a','b'],['a','b']],[['a','a'],['b','a']],[['a'],['b','a']]]) {
    assert.equal(reorderThreads(p,ids,expected),false); assert.deepEqual(p.threads,[b,a]);
  }
  const c=addThread(p,{text:'new',author:'owner',index:0});
  assert.deepEqual(p.threads,[b,a,c],'new comments append to a custom order');
});
const srv=await startServer({root:tmp('server'),args:['--no-agents']});
const u='https://order.example/article';
await test('HTTP order persists and a stale tab cannot undo it', async () => {
  assert.equal((await POST(srv.base,'/page',{url:u,title:'Order test'})).status,200);
  const ids=[];
  for(const text of ['First','Second','Third']) {
    const r=await POST(srv.base,'/thread',{url:u,quote:text,msg:{text}});
    assert.equal(r.status,200); ids.push(r.json.thread.id);
  }
  const reordered=[ids[2],ids[0],ids[1]];
  assert.equal((await POST(srv.base,'/thread-order',{url:u,ids:reordered,expected:ids})).status,200);
  assert.equal((await POST(srv.base,'/thread-order',{url:u,ids,expected:ids})).status,409);
  const r=await GET(srv.base,'/page?url='+encodeURIComponent(u));
  const page=r.json.page || r.json;
  assert.deepEqual(page.threads.map(t=>t.id),reordered);
  assert.equal(page.thread_order,'custom');
});
await test('THE DEFAULT IS THE ORDER WRITTEN: a comment on an earlier passage written later is #2; a manual order wins, and a new comment goes last', async () => {
  assert.deepEqual(THREAD_ORDERS, ['written', 'custom']);
  assert.throws(() => setThreadOrder({}, 'position'), /no such order/);
  assert.throws(() => setThreadOrder({ thread_order: 'custom' }, 'written'), /cannot go from custom to written/);
  assert.equal(threadOrderOf({}), 'written');
  // a stored record from before: threads in TEXT order (a was written second), no field; read, it is in written order, and nothing was rewritten
  const old = { url: 'https://order.example/old', title: 'Old', threads: [
    { id: 'early-in-text', quote: 'x', msgs: [{ author: 'owner', ts: '2026-12-02T10:00:00Z', text: 'written second' }] },
    { id: 'late-in-text', quote: 'y', msgs: [{ author: 'owner', ts: '2026-12-01T10:00:00Z', text: 'written first' }] } ] };
  assert.deepEqual(orderThreadsOf(old).map(t => t.id), ['late-in-text', 'early-in-text']);
  assert.deepEqual(old.threads.map(t => t.id), ['early-in-text', 'late-in-text'], 'the stored list itself is untouched');
  // a new comment on a passage EARLIER in the text (index 0) goes to the end
  const p = { threads: [] };
  const a = addThread(p, { text: 'one', author: 'owner', index: 0, ts: '2026-12-01T10:00:00Z' });
  const b = addThread(p, { text: 'two', author: 'owner', index: 0, ts: '2026-12-02T10:00:00Z' });
  assert.deepEqual(p.threads, [a, b], 'chronological even when the passage is earlier in the text');
  // over HTTP: the same, and a manual order survives a new comment (the new one last)
  const u2 = 'https://order.example/written';
  await POST(srv.base, '/page', { url: u2, title: 'W' });
  const ids = [];
  for (const [text, index] of [['First', 0], ['Second', 0], ['Third', 0]]) {
    const r = await POST(srv.base, '/thread', { url: u2, quote: text, msg: { text }, index });
    ids.push(r.json.thread.id);
  }
  const get = async () => (() => { const j = r => r.json.page || r.json; return j; })()(await GET(srv.base, '/page?url=' + encodeURIComponent(u2))).threads.map(t => t.id);
  assert.deepEqual(await get(), ids, 'written order, though each says it sits at the top');
  const mine = [ids[1], ids[2], ids[0]];
  assert.equal((await POST(srv.base, '/thread-order', { url: u2, ids: mine, expected: ids })).status, 200);
  const r4 = await POST(srv.base, '/thread', { url: u2, quote: 'Fourth', msg: { text: 'Fourth' }, index: 0 });
  assert.deepEqual(await get(), [...mine, r4.json.thread.id], 'the owner\'s order stands; the new comment is last');
});
cleanup(); console.log(`${passed()} passed, ${failures().length} failed`);
process.exitCode=failures().length?1:0;
