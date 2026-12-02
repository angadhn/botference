import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';
import { reorderThreads, addThread } from '../store.mjs';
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
cleanup(); console.log(`${passed()} passed, ${failures().length} failed`);
process.exitCode=failures().length?1:0;
