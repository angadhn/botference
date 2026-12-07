// Optional local FnDictate worker. Same Council auth/tunnel; Whisper stays default.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {MAX_AUDIO_BYTES, TRANSCRIBE_ENGINES} from './transcribe.mjs';
import {cleanupFormat} from './dictation-cleanup.mjs';

const worker = process.env.FNDICTATE_CLAUDE_WORKER || path.join(os.homedir(), 'Developer/FnDictate/build/Fn Dictate Claude Bridge.app/Contents/MacOS/ClaudeBridge');
// Completed clips replay in real time; leave room for startup/finalization
// within the existing HTTP proxy's timeout. Live WebSocket remains 3 minutes.
const MAX_CLIP_SECONDS = 90;
let busy = false;
let state = 'idle';
let lastUpload = null;
// Process-local troubleshooting metadata only: never retain audio, transcript,
// credentials or the worker's free-form error message in status/logs.
export function noteTranscriptionUpload(engine, result, context = {}) {
  const error = String(result?.body?.error || '');
  const codes = [
    [/empty transcript|no speech/i, 'empty_transcript'],
    [/not enabled/i, 'engine_disabled'], [/busy/i, 'busy'],
    [/90 seconds|too large/i, 'clip_too_long'],
    [/audio encoding|audio size|no audio/i, 'invalid_audio'],
    [/conversion/i, 'conversion_failed'], [/cancel|abort/i, 'cancelled'],
    [/timed out|did not|stopped responding/i, 'timeout'],
  ];
  lastUpload = Object.freeze({
    completed_at: new Date().toISOString(),
    engine: TRANSCRIBE_ENGINES.includes(engine) ? engine : 'whisper',
    status: Number(result?.status) || 500,
    app_context_present: Boolean(String(context?.origin_app || '').trim()),
    ...(process.env.FNDICTATE_DEBUG_APP_CONTEXT === '1' ? {debug_origin_app: typeof context?.origin_app === 'string' ? context.origin_app.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120) : null} : {}),
    requested_format: cleanupFormat(context),
    returned_format: ['email','message'].includes(result?.body?.format) ? result.body.format : null,
    cleanup: ['haiku','codex-luna','unavailable','not_needed'].includes(result?.body?.cleanup) ? result.body.cleanup : null,
    chars: typeof result?.body?.text === 'string' ? result.body.text.trim().length : 0,
    error: result?.body?.ok ? null : (codes.find(([pattern]) => pattern.test(error))?.[1] || 'transcription_failed'),
  });
}
export function transcriptionUploadStatus() { return lastUpload && {...lastUpload}; }
export function claudeDictationStatus() {
  return {available:process.env.COUNCIL_CLAUDE_DICTATION === '1' && fs.existsSync(worker), busy, state};
}
function begin(onEvent, sampleRate) {
  if (!claudeDictationStatus().available) throw new Error('Claude dictation experiment is not enabled');
  if (busy) throw new Error('Claude microphone is busy; use Whisper or wait');
  if (![16000,24000,44100,48000].includes(sampleRate)) throw new Error('Unsupported audio sample rate');
  busy = true; state = 'starting';
  const env = Object.fromEntries(['HOME','PATH','USER','LOGNAME','LANG','TMPDIR'].filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
  const child=spawn(worker,[],{env,stdio:['pipe','pipe','pipe']});
  let carry='', done=false, stopped=false, listening=false, finishing=false, bytes=0, started=Date.now(), lastAudio=Date.now(), finishAt=0;
  let terminateTimer, killTimer;
  const stop=()=>{
    if (stopped) return;
    stopped=true; state='stopping'; clearInterval(timer);
    if (!child.stdin.destroyed) child.stdin.end('{"op":"quit"}\n');
    terminateTimer=setTimeout(()=>child.kill('SIGTERM'),1500); terminateTimer.unref();
    // CoreAudio can block a native worker's main queue, including signal handlers.
    // Never let that leave the service permanently busy; the recovery helper
    // restores a saved audio route after an abnormal exit.
    killTimer=setTimeout(()=>child.kill('SIGKILL'),5000);killTimer.unref();
  };
  const error=message=>{if(!done){done=true;onEvent({type:'error',error:message});}stop();};
  const write=obj=>{
    if(stopped || child.stdin.destroyed) return;
    if(child.stdin.writableLength>1024*1024) return error('Audio upload is too far ahead');
    child.stdin.write(JSON.stringify(obj)+'\n');
  };
  const timer=setInterval(()=>{
    if(Date.now()-started>225000) error('Claude dictation timed out');
    else if(!listening&&!finishing&&Date.now()-started>45000) error('Claude did not become ready');
    else if(finishing&&Date.now()-finishAt>45000) error('Claude did not finalize');
    else if(listening && !done && Date.now()-lastAudio>12000) error('Audio connection stalled');
  },1000); timer.unref();
  child.stdin.on('error',()=>error('Claude input connection closed'));
  child.on('error',()=>error('Could not start Claude dictation worker'));
  child.stderr.on('data',()=>{}); // Do not expose account/setup logs remotely.
  child.on('close',async(code,signal)=>{
    clearInterval(timer);clearTimeout(terminateTimer);clearTimeout(killTimer);
    const unexpected=!done&&!stopped;stopped=true;
    if(unexpected){done=true;onEvent({type:'error',error:'Claude worker exited'});}
    if(code!==0||signal){
      state='recovering';
      await new Promise(resolve=>{
        const recovery=spawn(worker,['--recover-audio'],{env,stdio:'ignore'});
        const timeout=setTimeout(()=>{recovery.kill('SIGKILL');resolve();},10000);
        recovery.on('error',()=>{clearTimeout(timeout);resolve();});
        recovery.on('close',()=>{clearTimeout(timeout);resolve();});
      });
    }
    busy=false;state='idle';
  });
  child.stdout.on('data',chunk=>{
    carry+=chunk;
    if(carry.length>512*1024) return error('Invalid worker output');
    let nl;
    while((nl=carry.indexOf('\n'))>=0){
      const line=carry.slice(0,nl);carry=carry.slice(nl+1);
      let event;try{event=JSON.parse(line);}catch{return error('Invalid worker response');}
      if(event.type==='ready') write({op:'start',sampleRate});
      else if(event.type==='listening'){listening=true;state='recording';lastAudio=Date.now();onEvent(event);}
      else if(event.type==='partial' && !done) onEvent({type:'partial',text:String(event.text||'')});
      else if(event.type==='final' && !done){done=true;onEvent({type:'final',text:String(event.text||'')});stop();}
      else if(event.type==='error') error(String(event.error||'Claude dictation failed'));
    }
  });
  return {
    audio(pcm){
      if(!listening || finishing || stopped) throw new Error('Claude is not listening');
      if(typeof pcm!=='string' || pcm.length>60000 || !/^[A-Za-z0-9+/]*={0,2}$/.test(pcm)) throw new Error('Invalid audio packet');
      const n=Buffer.from(pcm,'base64').length;
      if(!n || n%4 || n>48000*4) throw new Error('Invalid PCM audio');
      bytes+=n;lastAudio=Date.now();
      if(bytes>sampleRate*4*180) throw new Error('Three-minute recording limit reached');
      write({op:'audio',pcm});
    },
    finish(){
      if(!listening || finishing || stopped)throw new Error('Claude is not listening');
      finishing=true;listening=false;finishAt=Date.now();state='finishing';write({op:'stop'});
    },
    cancel(){done=true;stop();},
  };
}
export function attachClaudeDictation(ws) {
  let session;
  const send=e=>ws.send(JSON.stringify(e));
  ws.onclose=()=>{clearTimeout(startTimer);session?.cancel();};
  const startTimer=setTimeout(()=>{if(!session)ws.close();},10000);startTimer.unref();
  ws.onmessage=line=>{
    try{
      const m=JSON.parse(line);
      if(m.op==='start' && !session){
        clearTimeout(startTimer);
        session=begin(e=>{send(e);if(['final','error'].includes(e.type))ws.close();},m.sampleRate);
      }else if(m.op==='audio' && session)session.audio(m.pcm);
      else if(m.op==='stop' && session)session.finish();
      else if(m.op==='cancel'){session?.cancel();ws.close();}
      else throw new Error('Invalid dictation command');
    }catch(e){send({type:'error',error:e.message});session?.cancel();ws.close();}
  };
}

// Completed phone clips use the same worker, but replay takes the clip duration.
export async function claudeTranscribeRequest(data, {signal}={}) {
  let session, child, temp;
  try{
    if(!claudeDictationStatus().available) throw new Error('Claude dictation experiment is not enabled');
    if(busy)throw new Error('Claude microphone is busy; use Whisper or wait');
    const encoded=String(data?.audio_b64||'');
    if(!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded))throw new Error('Invalid audio encoding');
    if(encoded.length>Math.ceil(MAX_AUDIO_BYTES*4/3)+8)throw new Error('Clip too large');
    const audio=Buffer.from(encoded,'base64');
    if(!audio.length || audio.length>MAX_AUDIO_BYTES)throw new Error('Invalid audio size');
    // iPhone M4A may put its metadata at the end: ffmpeg must be able to seek.
    // Keep only a private temporary input, always removed on success or failure.
    temp=fs.mkdtempSync(path.join(os.tmpdir(),'bf-claude-audio-'));
    const input=path.join(temp,'recording');fs.writeFileSync(input,audio,{mode:0o600});
    const pcm=await new Promise((resolve,reject)=>{
      child=spawn(process.env.BOTFERENCE_FFMPEG_BIN||'ffmpeg',['-v','error','-i',input,'-t',String(MAX_CLIP_SECONDS+1),'-ar','24000','-ac','1','-f','f32le','pipe:1'],{stdio:['ignore','pipe','pipe'],signal});
      let chunks=[],size=0;
      const timer=setTimeout(()=>{child.kill();reject(new Error('Audio conversion timed out'));},30000);
      child.stdout.on('data',b=>{size+=b.length;if(size>96000*MAX_CLIP_SECONDS){child.kill();reject(new Error('Claude phone recordings are limited to 90 seconds; use Whisper for longer clips'));}else chunks.push(b);});
      child.stderr.on('data',()=>{});
      child.on('error',e=>{clearTimeout(timer);reject(e);});
      child.on('close',code=>{clearTimeout(timer);code===0?resolve(Buffer.concat(chunks)):reject(new Error('Audio conversion failed'));});
    });
    if(!pcm.length)throw new Error('No audio');
    const started=Date.now();
    const result=await new Promise((resolve,reject)=>{
      const abort=()=>{session?.cancel();reject(new Error('Request cancelled'));};
      signal?.addEventListener('abort',abort,{once:true});
      const finish=(fn,value)=>{signal?.removeEventListener('abort',abort);fn(value);};
      session=begin(event=>{
        if(event.type==='error')finish(reject,new Error(event.error));
        if(event.type==='final')finish(resolve,event.text);
        if(event.type==='listening') (async()=>{
          for(let at=0;at<pcm.length;at+=9600){
            if(signal?.aborted)throw new Error('Request cancelled');
            session.audio(pcm.subarray(at,at+9600).toString('base64'));
            await delay(100,undefined,{signal});
          }
          session.finish();
        })().catch(e=>{session.cancel();finish(reject,e);});
      },24000);
      if(signal?.aborted)abort();
    });
    const text=String(result??'').trim();
    if(!text)return {status:422,body:{ok:false,error:'Claude returned an empty transcript. No speech was captured; try again or use Whisper.',engine:'claude-code'}};
    return {status:200,body:{ok:true,text,engine:'claude-code',took_ms:Date.now()-started}};
  }catch(e){session?.cancel();child?.kill();return {status:503,body:{ok:false,error:e.message}};}
  finally {if(temp)fs.rmSync(temp,{recursive:true,force:true});}
}
