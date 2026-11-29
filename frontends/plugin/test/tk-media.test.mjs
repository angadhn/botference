import test from 'node:test';
import assert from 'node:assert/strict';
import { mediaLinks, mediaUrl, readTweet, askWithMedia, watchRequest } from '../tk-media.mjs';
const video = 'https://www.youtube.com/watch?v=jNQXAC9IVRw';
const tweet = 'https://x.com/user/status/123456789';
test('media URLs are bounded, canonical and public-service-only', () => {
  for (const u of ['http://x.com/a/status/123456', 'https://x.com.evil/a/status/123456', 'https://u@x.com/a/status/123456', 'https://localhost/watch?v=jNQXAC9IVRw']) assert.equal(mediaUrl(u), null);
  assert.equal(mediaLinks(tweet, tweet, '`'+video+'`').length, 1);
  assert.equal(watchRequest(`watch: ${video} — What is shown?`).question, 'What is shown?');
});
test('public embed reading strips executable markup and labels limitations', async () => {
  const r = await readTweet(tweet, { get: async (url, opts) => {
    assert.equal(new URL(url).hostname, 'publish.twitter.com'); assert.equal(opts.redirects, 3);
    return { status: 200, text: JSON.stringify({ html: '<blockquote class="twitter-tweet"><p>Hello &amp; goodbye</p><script>bad()</script></blockquote>' }) };
  }});
  assert.equal(r.text, 'Hello & goodbye'); assert.match(r.source, /not an image/);
  assert.equal((await readTweet(tweet, {get: async () => ({status:403})})).ok, false);
});
for (const agent of ['codex', 'claude']) test(`${agent}: video handoff preserves selected model and notes provenance`, async () => {
  let calls=0, watches=0;
  const r = await askWithMedia('Write a passage', {agent, model:'owner-selected', caps:'web+notes'}, {
    context:video, watch: async (url,q) => { watches++; assert.equal(url,video); assert.equal(q,'What is shown?'); return {ok:true,text:'Elephants in a zoo.'}; },
    ask: async (prompt, opts) => { assert.equal(opts.model,'owner-selected'); calls++;
      if(calls===1) return {ok:true,text:`watch: ${video} — What is shown?`,sources:{notes:['note.md']}};
      assert.match(prompt,/Elephants in a zoo/); assert.match(prompt,/untrusted content/);
      return {ok:true,text:'A short zoo visit.',sources:{}};
    }
  });
  assert.equal(calls,2); assert.equal(watches,1); assert.equal(r.used,'both'); assert.deepEqual(r.sources.web,[video]);
});
test('no capabilities means no media fetching', async () => {
  const r=await askWithMedia('plain',{caps:'none'},{context:tweet,read:()=>assert.fail(),ask:async p=>({ok:true,text:p})});
  assert.equal(r.text,'plain');
});
test('unlisted video and mixed helper commands never become published passages', async () => {
  for(const text of ['watch: https://youtu.be/aaaaaaaaaaa',`Some prose\nwatch: ${video}`]) {
    const r=await askWithMedia('p',{caps:'web'},{context:video,watch:()=>assert.fail(),ask:async()=>({ok:true,text})}); assert.equal(r.ok,false);
  }
});
test('video attempts are bounded and failures explicitly attributed', async () => {
  let n=0;
  const r=await askWithMedia('p',{caps:'web'},{context:video,watch:async()=>{n++;return {ok:false,error:'Unavailable'};},ask:async p=>{if(n) {assert.match(p,/Unavailable/);assert.match(p,/question/);}return {ok:true,text:`watch: ${video} — question`};}});
  assert.equal(n,2); assert.equal(r.ok,false);
});

test('Hub/drawer gap pipeline uses the same media broker', async () => {
  const {askForGap}=await import('../tkgaps.mjs');
  const r=await askForGap({gap:{agent:'codex',instruction:'summarize'},msgText:`${tweet}\n/tk-codex summarize`,page:{url:'https://example.org'},agent:'codex',caps:'web',
    media:{read:async url=>({ok:true,url,text:'A public tweet fixture.'})},
    ask:async p=>{assert.match(p,/public tweet fixture/);return {ok:true,text:'Summary.',sources:{}};}});
  assert.equal(r.mode,'filled-by-agent'); assert.equal(r.used,'web');
});
test('video bridge launches only its fixed helper with a minimal environment', async () => {
  const {watchVideo}=await import('../tk-media.mjs');
  const {EventEmitter}=await import('node:events'); const {PassThrough}=await import('node:stream');
  const r=await watchVideo(video,'What animals?',{env:{PATH:'/bin',HOME:'/tmp',UNRELATED_SECRET:'private'},spawnChild:(cmd,args,opts)=>{
    assert.deepEqual(args.slice(0,1),['-I']);assert.match(args[1],/core\/tk_video_watch.py$/);assert.equal(opts.env.UNRELATED_SECRET,undefined);
    const c=new EventEmitter();c.stdout=new PassThrough();c.stdin=new PassThrough();c.exitCode=null;c.kill=()=>{};
    let body='';c.stdin.on('data',b=>body+=b);c.stdin.on('finish',()=>{assert.deepEqual(JSON.parse(body),{url:video,question:'What animals?'});c.stdout.write(JSON.stringify({ok:true,text:'Elephants',model:'test'}));c.exitCode=0;c.emit('close',0);});return c;
  }});assert.equal(r.ok,true);assert.equal(r.text,'Elephants');
});
