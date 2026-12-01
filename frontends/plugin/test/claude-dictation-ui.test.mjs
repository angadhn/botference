import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {Window} from '../../../tests/node_modules/happy-dom/lib/index.js';

const source=fs.readFileSync(new URL('../../council/assets/claude-dictation.js',import.meta.url),'utf8');
const tick=()=>new Promise(r=>setImmediate(r));
function fixture({permission,whisperBusy=false,saved}={}){
  const window=new Window({url:'https://council.test/'});
  window.document.body.innerHTML='<textarea id="input"></textarea><button id="mic"></button><button id="send"></button><span class="composer-hint">Enter to send</span>';
  const sockets=[],nodes=[],streams=[],messages=[];
  const media=()=>{
    const track={label:'Physical mic',stopped:false,getSettings:()=>({deviceId:'physical'}),applyConstraints:async()=>{},stop(){this.stopped=true;}};
    const stream={getTracks:()=>[track],getAudioTracks:()=>[track]};streams.push(stream);return stream;
  };
  Object.defineProperty(window.navigator,'mediaDevices',{value:{getUserMedia:permission||(()=>Promise.resolve(media())),enumerateDevices:async()=>[]}});
  class Socket{
    constructor(){this.readyState=0;this.bufferedAmount=0;this.sent=[];sockets.push(this);}
    open(){this.readyState=1;this.onopen?.();}
    send(s){this.sent.push(JSON.parse(s));}
    close(){this.readyState=3;this.onclose?.();}
    receive(e){this.onmessage({data:JSON.stringify(e)});}
  }
  window.WebSocket=Socket;
  window.AudioContext=class{
    sampleRate=48000;audioWorklet={addModule:async()=>{}};
    resume=async()=>{};close=async()=>{};
    createMediaStreamSource=()=>({connect(){},disconnect(){}});
    createGain=()=>({gain:{value:1},connect(){},disconnect(){}});
  };
  window.AudioWorkletNode=class{
    constructor(){nodes.push(this);this.port={postMessage:()=>{
      this.port.onmessage({data:new Float32Array([.1,.2]).buffer});this.port.onmessage({data:'finished'});
    }};}
    connect(){}disconnect(){}
  };
  if(saved)window.localStorage.setItem('botference.dictation-engine',saved);
  window.eval(source);
  const mic=window.document.getElementById('mic'),input=window.document.getElementById('input');
  input.value='before after';input.setSelectionRange(7,7);
  const api=window.initClaudeDictation({mic,input,onChange(){},toast:s=>messages.push(s),isWhisperBusy:()=>whisperBusy});
  const restored=api.select.value;api.select.value='claude';
  return {window,api,mic,input,sockets,nodes,streams,messages,media,restored};
}
test('live partials stay in draft, Enter cannot submit, tail is sent before stop, final restores editing',async()=>{
  const f=fixture();let submitted=0;f.input.addEventListener('keydown',()=>submitted++);
  f.mic.click();await tick();f.sockets[0].open();f.sockets[0].receive({type:'listening'});
  f.sockets[0].receive({type:'partial',text:'hello'});assert.equal(f.input.value,'before hello after');assert.equal(f.input.readOnly,true);
  f.input.dispatchEvent(new f.window.KeyboardEvent('keydown',{key:'Enter',bubbles:true}));assert.equal(submitted,0);
  f.mic.click();await tick();assert.deepEqual(f.sockets[0].sent.map(m=>m.op),['start','audio','stop']);
  f.sockets[0].receive({type:'final',text:'hello world'});assert.equal(f.input.value,'before hello world after');assert.equal(f.input.readOnly,false);assert.equal(f.api.active,false);assert.equal(f.streams[0].getTracks()[0].stopped,true);
  await f.window.happyDOM.close();
});
test('cancel during microphone permission closes late stream and never starts a socket',async()=>{
  let grant;const f=fixture({permission:()=>new Promise(r=>grant=r)});
  f.mic.click();f.api.cancel();grant(f.media());await tick();
  assert.equal(f.sockets.length,0);assert.equal(f.streams[0].getTracks()[0].stopped,true);assert.equal(f.input.value,'before after');
  await f.window.happyDOM.close();
});
test('Whisper recording is not intercepted and a failed Claude session restores original draft',async()=>{
  const busy=fixture({whisperBusy:true});let oldMic=0;busy.mic.addEventListener('click',()=>oldMic++);busy.mic.click();assert.equal(oldMic,1);assert.equal(busy.api.active,false);await busy.window.happyDOM.close();
  const f=fixture();f.mic.click();await tick();f.sockets[0].open();f.sockets[0].receive({type:'listening'});f.sockets[0].receive({type:'partial',text:'partial'});f.sockets[0].receive({type:'error',error:'busy'});
  assert.equal(f.input.value,'before after');assert.equal(f.api.active,false);assert.match(f.messages[0],/Whisper/);await f.window.happyDOM.close();
});

test('dictation preference survives initialization and changes are saved',async()=>{
 const f=fixture({saved:'claude'});assert.equal(f.restored,'claude');
 f.api.select.value='whisper';f.api.select.dispatchEvent(new f.window.Event('change'));
 assert.equal(f.window.localStorage.getItem('botference.dictation-engine'),'whisper');await f.window.happyDOM.close();
 const invalid=fixture({saved:'bogus'});assert.equal(invalid.restored,'whisper');await invalid.window.happyDOM.close();
});
