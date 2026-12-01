import test from 'node:test';import assert from 'node:assert/strict';
import {formatDictation,runCleanup,wantsEmailCleanup} from '../../shared/dictation-cleanup.mjs';
const original={status:200,body:{ok:true,text:'Hello Alex thanks Sam',engine:'whisper'}};
test('only Outlook or explicit email format requests cleanup',async()=>{
 for(const origin_app of ['WhatsApp','Shortcuts',''])assert.equal(await formatDictation({origin_app},original,{run:()=>{throw Error('must not run');}}),original);
 assert.ok(wantsEmailCleanup({origin_app:'Microsoft Outlook'}));assert.ok(wantsEmailCleanup({origin_app:'com.microsoft.Office.Outlook'}));
 const r=await formatDictation({origin_app:'Outlook'},original,{run:async()=>({text:'Hello Alex,\n\nThanks,\nSam',model:'codex-luna'})});assert.equal(r.body.cleanup,'codex-luna');assert.match(r.body.text,/\n\n/);assert.equal(original.body.text,'Hello Alex thanks Sam');
});
test('failed transcription or cleanup never invents a success or loses original text',async()=>{
 const bad={status:401,body:{ok:false,error:'auth required'}};assert.equal(await formatDictation({format:'email'},bad),bad);
 for(const run of [async()=>{throw Error('quota');},async()=>'',async()=> 'x'.repeat(64000)]){const r=await formatDictation({format:'email'},original,{run});assert.equal(r.body.text,original.body.text);assert.equal(r.body.cleanup,'unavailable');}
});
test('Haiku failure falls back to Codex and subsequent requests skip unavailable Haiku',async()=>{
 let h=0,c=0;const opts={haiku:async()=>{h++;throw Error('quota');},codex:async()=>{c++;return 'Email';}};
 assert.equal((await runCleanup('words',opts)).model,'codex-luna');await runCleanup('words',opts);assert.equal(h,1);assert.equal(c,2);
});
