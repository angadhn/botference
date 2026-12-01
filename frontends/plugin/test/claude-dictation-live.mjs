// Explicit integration check with the signed-in Claude worker and BlackHole.
// node frontends/plugin/test/claude-dictation-live.mjs /path/to/synthetic.m4a
// Changes the Mac input temporarily; do not run alongside desktop dictation.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {attachWs} from '../../review/ws.mjs';

const clip=process.argv[2];if(!clip)throw Error('Supply a synthetic speech clip');
process.env.COUNCIL_CLAUDE_DICTATION='1';
const {attachClaudeDictation,claudeTranscribeRequest,claudeDictationStatus}=await import('../../shared/claude-dictation.mjs');
const server=http.createServer(async(req,res)=>{
  const chunks=[];for await(const c of req)chunks.push(c);
  const result=await claudeTranscribeRequest(JSON.parse(Buffer.concat(chunks)));
  res.writeHead(result.status,{'content-type':'application/json'}).end(JSON.stringify(result.body));
});
attachWs(server,{onOpen:attachClaudeDictation});
server.listen(0,'127.0.0.1');await once(server,'listening');
const base=`http://127.0.0.1:${server.address().port}`;
const pcm=execFileSync(process.env.BOTFERENCE_FFMPEG_BIN||'ffmpeg',['-v','error','-i',clip,'-f','f32le','-ar','24000','-ac','1','-']);
let ws;const start=Date.now();
try{
  let partials=0;
  const final=await new Promise((resolve,reject)=>{
    ws=new WebSocket(base.replace('http','ws')+'/ws?dictation=claude');
    const timer=setTimeout(()=>reject(Error('live test timed out')),60000);
    ws.onopen=()=>ws.send(JSON.stringify({op:'start',sampleRate:24000}));
    ws.onerror=()=>reject(Error('WebSocket error'));
    ws.onmessage=async({data})=>{
      const e=JSON.parse(data);
      if(e.type==='error'){clearTimeout(timer);reject(Error(e.error));}
      if(e.type==='partial')partials++;
      if(e.type==='final'){clearTimeout(timer);resolve(e.text);}
      if(e.type==='listening'){
        try{for(let at=0;at<pcm.length;at+=9600){ws.send(JSON.stringify({op:'audio',pcm:pcm.subarray(at,at+9600).toString('base64')}));await delay(100);}ws.send('{"op":"stop"}');}catch(e){reject(e);}
      }
    };
  });
  assert.ok(partials>0);assert.ok(final.trim());console.log(JSON.stringify({path:'live-websocket',partials,text:final,took_ms:Date.now()-start}));
  for(let i=0;i<100&&claudeDictationStatus().busy;i++)await delay(50);
  assert.equal(claudeDictationStatus().busy,false);
  const response=await fetch(base+'/transcribe',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({engine:'claude-code',audio_b64:fs.readFileSync(clip).toString('base64')})});
  const body=await response.json();assert.equal(response.status,200,JSON.stringify(body));assert.ok(body.text.trim());assert.equal(body.engine,'claude-code');
  console.log(JSON.stringify({path:'phone-http',...body}));
}finally{
  ws?.close();server.close();
  for(let i=0;i<100&&claudeDictationStatus().busy;i++)await delay(50);
}
