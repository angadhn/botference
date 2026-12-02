// Protocol/lifecycle tests use a disposable worker, never the microphone/account.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {attachWs} from '../../review/ws.mjs';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'bf-claude-test-'));
const worker=path.join(dir,'worker');
fs.writeFileSync(worker,`#!${process.execPath}
import readline from 'node:readline';
import fs from 'node:fs';
if(process.argv.includes('--recover-audio')){fs.writeFileSync(${JSON.stringify(path.join(dir,'recovered'))},'yes');process.exit(0);}
const send=e=>console.log(JSON.stringify(e));
send({type:'ready'});
readline.createInterface({input:process.stdin}).on('line',line=>{
  const m=JSON.parse(line);
  if(m.op==='start'&&m.sampleRate===16000)process.exit(2);
  if(m.op==='start'&&m.sampleRate===44100){process.on('SIGTERM',()=>{});fs.writeSync(1,JSON.stringify({type:'listening'})+'\\n');while(true){}}
  if(m.op==='start')send({type:'listening'});
  if(m.op==='audio')send({type:'partial',text:'hello'});
  if(m.op==='stop')send({type:'final',text:fs.existsSync(${JSON.stringify(path.join(dir,'reply'))})?fs.readFileSync(${JSON.stringify(path.join(dir,'reply'))},'utf8'):(process.env.COUNCIL_PASSWORD?'SECRET LEAK':'hello world')});
  if(m.op==='quit')process.exit(0);
});
`,{mode:0o700});
process.env.FNDICTATE_CLAUDE_WORKER=worker;
process.env.COUNCIL_CLAUDE_DICTATION='1';
process.env.COUNCIL_PASSWORD='test-only-not-a-real-password';
const {attachClaudeDictation,claudeDictationStatus,claudeTranscribeRequest,noteTranscriptionUpload,transcriptionUploadStatus}=await import('../../shared/claude-dictation.mjs');
process.env.COUNCIL_NO_LISTEN='1';
process.env.BOTFERENCE_PROJECT_ROOT=dir;
process.env.BOTFERENCE_SECRETS_DIR=path.join(dir,'secrets');
process.argv.push('--hosted');
const {handler}=await import('../../council/server.mjs');
const council=http.createServer(handler);council.listen(0,'127.0.0.1');await once(council,'listening');
const councilURL=`http://127.0.0.1:${council.address().port}`;
const auth={authorization:'Basic '+Buffer.from(':test-only-not-a-real-password').toString('base64')};
const server=http.createServer();
attachWs(server,{authorize:req=>req.headers.cookie==='auth=test',onOpen:attachClaudeDictation});
server.listen(0,'127.0.0.1');await once(server,'listening');
const url=`ws://127.0.0.1:${server.address().port}/ws?dictation=claude`;
const clients=new Set();
async function connect(){
  const ws=new WebSocket(url,{headers:{cookie:'auth=test'}});clients.add(ws);
  const queue=[],waiters=[];
  ws.addEventListener('message',e=>{const m=JSON.parse(e.data);const f=waiters.shift();f?f(m):queue.push(m);});
  await once(ws,'open');
  return {ws,send:m=>ws.send(JSON.stringify(m)),next:()=>queue.length?Promise.resolve(queue.shift()):Promise.race([new Promise(r=>waiters.push(r)),delay(4000).then(()=>{throw Error('event timeout');})])};
}
async function free(timeout=2000){for(let i=0;i<timeout/20&&claudeDictationStatus().busy;i++)await delay(20);assert.equal(claudeDictationStatus().busy,false);}
test.after(async()=>{for(const c of clients)c.close();await free();server.close();council.close();fs.rmSync(dir,{recursive:true,force:true});});

test('authenticated WS streams partial/final, isolates credentials, serializes microphone access',async()=>{
  const a=await connect();a.send({op:'start',sampleRate:24000});assert.equal((await a.next()).type,'listening');
  const b=await connect();b.send({op:'start',sampleRate:24000});assert.match((await b.next()).error,/busy/);
  a.send({op:'audio',pcm:Buffer.alloc(400).toString('base64')});assert.deepEqual(await a.next(),{type:'partial',text:'hello'});
  a.send({op:'stop'});assert.deepEqual(await a.next(),{type:'final',text:'hello world'});await free();
});
test('disconnect releases worker, and invalid audio gets an error without keeping microphone busy',async()=>{
  const a=await connect();a.send({op:'start',sampleRate:24000});await a.next();a.ws.close();await free();
  const b=await connect();b.send({op:'start',sampleRate:24000});await b.next();b.send({op:'audio',pcm:'!'});
  assert.match((await b.next()).error,/Invalid audio/);await free();
});
test('unsupported sample rates and disabled experiment cannot start worker',async()=>{
  const a=await connect();a.send({op:'start',sampleRate:123});assert.match((await a.next()).error,/sample rate/);await free();
  process.env.COUNCIL_CLAUDE_DICTATION='0';
  const b=await connect();b.send({op:'start',sampleRate:24000});assert.match((await b.next()).error,/not enabled/);
  process.env.COUNCIL_CLAUDE_DICTATION='1';await free();
});
test('abnormal native exit runs recovery before releasing microphone lock',async()=>{
  const a=await connect();a.send({op:'start',sampleRate:16000});assert.match((await a.next()).error,/exited/);await free();
  assert.equal(fs.readFileSync(path.join(dir,'recovered'),'utf8'),'yes');assert.equal(claudeDictationStatus().state,'idle');
});
test('cancel can terminate a blocked native process and recover instead of staying busy forever',async()=>{
  const a=await connect();a.send({op:'start',sampleRate:44100});assert.equal((await a.next()).type,'listening');a.ws.close();await free(8000);
  assert.equal(fs.readFileSync(path.join(dir,'recovered'),'utf8'),'yes');
});
test('completed phone recording returns final text through same worker',async()=>{
  const pcm=Buffer.alloc(4800);const wav=Buffer.alloc(44+pcm.length);
  wav.write('RIFF');wav.writeUInt32LE(wav.length-8,4);wav.write('WAVEfmt ',8);wav.writeUInt32LE(16,16);
  wav.writeUInt16LE(1,20);wav.writeUInt16LE(1,22);wav.writeUInt32LE(24000,24);wav.writeUInt32LE(48000,28);wav.writeUInt16LE(2,32);wav.writeUInt16LE(16,34);wav.write('data',36);wav.writeUInt32LE(pcm.length,40);
  const result=await claudeTranscribeRequest({audio_b64:wav.toString('base64')});
  assert.equal(result.status,200,JSON.stringify(result.body));assert.equal(result.body.text,'hello world');assert.equal(result.body.engine,'claude-code');await free();
  const invalid=await claudeTranscribeRequest({audio_b64:'!!!'});assert.equal(invalid.body.ok,false);
  const long=Buffer.alloc(44+48000*91);wav.copy(long,0,0,44);long.writeUInt32LE(long.length-8,4);long.writeUInt32LE(long.length-44,40);
  const limited=await claudeTranscribeRequest({audio_b64:long.toString('base64')});assert.equal(limited.body.ok,false);assert.match(limited.body.error,/90 seconds/);
  for(const endpoint of ['/transcribe','/dictation/transcribe']){
    const post=body=>fetch(councilURL+endpoint,{method:'POST',headers:{...auth,'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal((await fetch(councilURL+endpoint)).status,401,'actual Council endpoint requires auth');
    assert.equal((await fetch(councilURL+endpoint,{method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,401,'POST also requires auth');
    const status=await (await fetch(councilURL+endpoint,{headers:auth})).json();assert.equal(status.claude.available,true);
    const defaultEngine=await post({});assert.equal(defaultEngine.status,400,'omitted engine still reaches Whisper validation');
    const claude=await post({engine:'claude-code',audio_b64:wav.toString('base64')});assert.equal(claude.status,200);assert.equal((await claude.json()).text,'hello world');await free();
    const diagnostic=(await (await fetch(councilURL+endpoint,{headers:auth})).json()).last_upload;
    assert.deepEqual(Object.keys(diagnostic).sort(),['app_context_present','chars','cleanup','completed_at','engine','error','requested_format','returned_format','status']);
    assert.equal(diagnostic.engine,'claude-code');assert.equal(diagnostic.status,200);assert.equal(diagnostic.chars,11);assert.equal(diagnostic.error,null);
    assert.ok(!JSON.stringify(diagnostic).includes('hello world'),'diagnostic never contains transcript');
  }
  for(const text of ['', ' \n\t ']){
    fs.writeFileSync(path.join(dir,'reply'),text);
    const response=await fetch(councilURL+'/transcribe',{method:'POST',headers:{...auth,'content-type':'application/json'},body:JSON.stringify({engine:'claude-code',audio_b64:wav.toString('base64')})});
    const body=await response.json();assert.equal(response.status,422);assert.equal(body.ok,false);assert.match(body.error,/empty transcript/);assert.equal(body.text,undefined);await free();
    const diagnostic=(await (await fetch(councilURL+'/transcribe',{headers:auth})).json()).last_upload;
    assert.equal(diagnostic.status,422);assert.equal(diagnostic.chars,0);assert.equal(diagnostic.error,'empty_transcript');
  }
  fs.unlinkSync(path.join(dir,'reply'));
});
test('upload diagnostics retain safe metadata only and cannot be mutated by callers',()=>{
  noteTranscriptionUpload('whisper',{status:503,body:{ok:false,error:'unrecognized private worker detail'}});
  const status=transcriptionUploadStatus();assert.equal(status.engine,'whisper');assert.equal(status.error,'transcription_failed');assert.equal(status.chars,0);
  assert.ok(!JSON.stringify(status).includes('private'));status.error='mutated';assert.equal(transcriptionUploadStatus().error,'transcription_failed');
});

test('upload diagnostics distinguish app detection from formatter fallback without keeping app names',()=>{
 noteTranscriptionUpload('whisper',{status:200,body:{ok:true,text:'private words',format:'message',cleanup:'codex-luna'}},{origin_app:'WhatsApp'});
 let s=transcriptionUploadStatus();assert.equal(s.requested_format,'message');assert.equal(s.returned_format,'message');assert.equal(s.cleanup,'codex-luna');assert.equal(s.app_context_present,true);assert.ok(!JSON.stringify(s).includes('WhatsApp'));assert.ok(!JSON.stringify(s).includes('private words'));
 noteTranscriptionUpload('whisper',{status:200,body:{ok:true,text:'words',cleanup:'unavailable'}},{origin_app:'WhatsApp'});
 s=transcriptionUploadStatus();assert.equal(s.requested_format,'message');assert.equal(s.returned_format,null);assert.equal(s.cleanup,'unavailable');
 noteTranscriptionUpload('whisper',{status:200,body:{ok:true,text:'words'}},{origin_app:'private unknown app'});
 s=transcriptionUploadStatus();assert.equal(s.requested_format,null);assert.equal(s.app_context_present,true);assert.ok(!JSON.stringify(s).includes('private unknown app'));
});

test('opt-in app debugging keeps only the bounded app label, never transcript',()=>{
 const before=process.env.FNDICTATE_DEBUG_APP_CONTEXT;
 try {
  process.env.FNDICTATE_DEBUG_APP_CONTEXT='1';
  noteTranscriptionUpload('whisper',{status:200,body:{ok:true,text:'secret transcript'}},{origin_app:'WA Business\n'});
  assert.equal(transcriptionUploadStatus().debug_origin_app,'WA Business');
  assert.ok(!JSON.stringify(transcriptionUploadStatus()).includes('secret transcript'));
  delete process.env.FNDICTATE_DEBUG_APP_CONTEXT;
  noteTranscriptionUpload('whisper',{status:200,body:{ok:true,text:'words'}},{origin_app:'WA Business'});
  assert.equal(transcriptionUploadStatus().debug_origin_app,undefined);
 } finally {if(before===undefined)delete process.env.FNDICTATE_DEBUG_APP_CONTEXT;else process.env.FNDICTATE_DEBUG_APP_CONTEXT=before;}
});
