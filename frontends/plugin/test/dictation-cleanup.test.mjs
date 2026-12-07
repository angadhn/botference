import test from 'node:test';import assert from 'node:assert/strict';
import {formatDictation,runCleanup,wantsEmailCleanup,cleanupFormat,MESSAGE_PROMPT,needsMessageCleanup,delistMessage,spokenEnumeration} from '../../shared/dictation-cleanup.mjs';
const longMessage={status:200,body:{ok:true,text:'Please keep every point in this longer message. '.repeat(8),engine:'whisper'}};
const original={status:200,body:{ok:true,text:'Hello Alex thanks Sam',engine:'whisper'}};
test('email apps request email formatting; unknown apps stay unchanged',async()=>{
 for(const origin_app of ['Safari','Shortcuts',''])assert.equal(await formatDictation({origin_app},original,{run:()=>{throw Error('must not run');}}),original);
 assert.ok(wantsEmailCleanup({origin_app:'Microsoft Outlook'}));assert.ok(wantsEmailCleanup({origin_app:'com.microsoft.Office.Outlook'}));
 const r=await formatDictation({origin_app:'Outlook'},original,{run:async()=>({text:'Hello Alex,\n\nThanks,\nSam',model:'codex-luna'})});assert.equal(r.body.cleanup,'codex-luna');assert.match(r.body.text,/\n\n/);assert.equal(original.body.text,'Hello Alex thanks Sam');
});
test('failed transcription or cleanup never invents a success or loses original text',async()=>{
 const bad={status:401,body:{ok:false,error:'auth required'}};assert.equal(await formatDictation({format:'email'},bad),bad);
 for(const run of [async()=>{throw Error('quota');},async()=>'',async()=> 'x'.repeat(64000)]){const r=await formatDictation({format:'email'},original,{run});assert.equal(r.body.text,original.body.text+'\n\nCleanup: unavailable (original transcript)');assert.equal(r.body.cleanup,'unavailable');}
});
test('successful Claude cleanup never calls Luna',async()=>{
 const result=await runCleanup('words',{haiku:async()=> 'Cleaned by Claude.',codex:async()=>{throw Error('Luna must not run');}});
 assert.equal(result.model,'haiku');assert.equal(result.text,'Cleaned by Claude.');
});
test('Haiku failure falls back to Codex and subsequent requests skip unavailable Haiku',async()=>{
 let h=0,c=0;const opts={haiku:async()=>{h++;throw Error('quota');},codex:async()=>{c++;return 'Email';}};
 assert.equal((await runCleanup('words',opts)).model,'codex-luna');await runCleanup('words',opts);assert.equal(h,1);assert.equal(c,2);
});

test('phone email and messaging apps select the correct format',async()=>{
 for(const app of ['Mail','Gmail','Outlook','Spark','Proton Mail','Yahoo Mail','Fastmail','com.apple.mobilemail'])assert.equal(cleanupFormat({origin_app:app}),'email',app);
 for(const app of ['Messages','WhatsApp','WhatsApp Business','WA Business','net.whatsapp.WhatsAppSMB','Signal','Telegram','Messenger','Slack','Teams','Discord'])assert.equal(cleanupFormat({origin_app:app}),'message',app);
 let seen;const r=await formatDictation({origin_app:'WhatsApp'},longMessage,{run:async(text,opts)=>{seen=opts.format;return {text:'1. Meet at 5.\n2. Bring the report.',model:'codex-luna'};}});
 assert.equal(seen,'message');assert.equal(r.body.format,'message');assert.equal(r.body.cleanup,'codex-luna');assert.equal(r.body.text,'Meet at 5.\n\nBring the report.\n\nCleanup: Codex GPT-6-Luna');
 assert.match(MESSAGE_PROMPT,/every distinct point/);assert.match(MESSAGE_PROMPT,/blank line/);assert.match(MESSAGE_PROMPT,/Use a numbered list only when the speaker clearly enumerated/);assert.match(MESSAGE_PROMPT,/never return more than three sentences as one block/);assert.match(MESSAGE_PROMPT,/Never use bullets or Markdown/);assert.doesNotMatch(MESSAGE_PROMPT,/concise numbered list/);
});
test('message cleanup failure preserves the complete transcript',async()=>{
 const r=await formatDictation({origin_app:'Signal'},longMessage,{run:async()=>{throw Error('offline');}});assert.equal(r.body.text,longMessage.body.text.trimEnd()+'\n\nCleanup: unavailable (original transcript)');assert.equal(r.body.cleanup,'unavailable');
});

test('short messages keep every character and never call a formatter',async()=>{
 const input={status:200,body:{ok:true,text:'Oh brilliant. Another meeting that could have been an email 🙃'}};
 const r=await formatDictation({origin_app:'WhatsApp'},input,{run:async()=>{throw Error('must not run');}});
 assert.equal(r.body.text,input.body.text+'\n\nCleanup: not needed (short message)');assert.equal(r.body.cleanup,'not_needed');
 assert.equal(needsMessageCleanup('a '.repeat(40)),false);assert.equal(needsMessageCleanup('a '.repeat(41)),true);
 assert.equal(needsMessageCleanup('x'.repeat(240)),false);assert.equal(needsMessageCleanup('x'.repeat(241)),true);
});
test('short emails still receive paragraph formatting',async()=>{
 let calls=0;await formatDictation({origin_app:'Gmail'},original,{run:async()=>{calls++;return 'Hello Alex,\n\nThanks,\nSam';}});assert.equal(calls,1);
});

test('WA Business long dictation is shortened; short dictation remains intact', async()=>{
 let calls=0;
 const run=async(text,opts)=>{calls++;assert.equal(opts.format,'message');return {text:'1. Meet at 5.\n2. Bring the report.',model:'codex-luna'};};
 const r=await formatDictation({origin_app:' WA Business '},longMessage,{run});
 assert.equal(calls,1);assert.equal(r.body.cleanup,'codex-luna');assert.equal(r.body.format,'message');
 const short=await formatDictation({origin_app:'WA Business'},original,{run});
 assert.equal(calls,1);assert.equal(short.body.text,original.body.text+'\n\nCleanup: not needed (short message)');assert.equal(short.body.cleanup,'not_needed');
});

test('iOS app labels ignore invisible direction marks without matching unrelated names', async()=>{
 for(const origin_app of ['\u200eWA Business','\u200fWA Business','\u2066WA Business\u2069','WA\u00a0Business']) {
  assert.equal(cleanupFormat({origin_app}),'message');
  let calls=0;
  const result=await formatDictation({origin_app},longMessage,{run:async()=>{calls++;return {text:'Shortened message.',model:'codex-luna'};}});
  assert.equal(calls,1);assert.equal(result.body.cleanup,'codex-luna');
 }
 assert.equal(cleanupFormat({origin_app:'Not WA Business'}),null);
});

test('cleanup footer comes from the successful runner, not model self-identification',async()=>{
 for(const [model,label] of [['haiku','Claude Haiku'],['codex-luna','Codex GPT-6-Luna']]) {
  const r=await formatDictation({origin_app:'Outlook'},original,{run:async()=>({text:'Hello Alex.',model})});
  assert.equal(r.body.text,'Hello Alex.\n\nCleanup: '+label);assert.equal(r.body.cleanup_label,label);
 }
 const r=await formatDictation({origin_app:'Outlook'},original,{run:async()=> 'Hello Alex.'});
 assert.equal(r.body.cleanup,'unknown');assert.match(r.body.text,/Cleanup: model not reported$/);
});

test('delistMessage turns list lines into paragraphs and leaves other text alone',()=>{
 assert.equal(delistMessage('1. Meet at 5.\n2) Bring it.\n- Call Sam\n* Ask Al\n\u2022 Done'),'Meet at 5.\n\nBring it.\n\nCall Sam\n\nAsk Al\n\nDone');
 assert.equal(delistMessage('Two things:\n1. A\n   more A\n2. B'),'Two things:\n\nA more A\n\nB');
 for(const t of ['Plain one.\n\nPlain two.','It is -5 degrees\n2024 was good','No list here.','']) assert.equal(delistMessage(t),t);
});
test('a listing model reply for a message is delisted; email replies are untouched',async()=>{
 const reply={text:'1. One\n2. Two',model:'haiku'};
 const m=await formatDictation({origin_app:'Signal'},longMessage,{run:async()=>reply});assert.match(m.body.text,/^One\n\nTwo\n\nCleanup/);
 const e=await formatDictation({origin_app:'Gmail'},original,{run:async()=>reply});assert.match(e.body.text,/^1\. One\n2\. Two/);
});

test('a list the speaker enumerated keeps its numbers; bullets still go; no cue means paragraphs',()=>{
 assert.equal(spokenEnumeration('First, book the room. Second, tell Sam. Third, pay.'),true);
 assert.equal(spokenEnumeration('Three things: the room, Sam and the bill.'),true);
 assert.equal(spokenEnumeration('I was first in line and it was fine.'),false);
 assert.equal(delistMessage('Three things:\n1. Room\n2. Sam\n3. Pay',{numbered:true}),'Three things:\n1. Room\n2. Sam\n3. Pay');
 assert.equal(delistMessage('Plan:\n- Room\n- Sam',{numbered:true}),'Plan:\nRoom\nSam');
 assert.equal(delistMessage('1. Room\n2. Sam'),'Room\n\nSam');
});
test('a message reply keeps numbers only when the dictation enumerated',async()=>{
 const long=w=>w+' '+'filler words to pass the limit '.repeat(10);
 const run=async()=>({text:'Plan:\n1. Room\n2. Sam',model:'haiku'});
 const ok={status:200,body:{ok:true,text:''}};
 const a=await formatDictation({origin_app:'WhatsApp'},{...ok,body:{ok:true,text:long('first the room second Sam')}},{run});
 assert.match(a.body.text,/^Plan:\n1\. Room\n2\. Sam/);
 const b=await formatDictation({origin_app:'WhatsApp'},{...ok,body:{ok:true,text:long('the room and Sam')}},{run});
 assert.match(b.body.text,/^Plan:\n\nRoom\n\nSam/);
});
