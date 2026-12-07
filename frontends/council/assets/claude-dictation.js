// Optional Claude live dictation. Loaded alongside Council; Whisper remains default.
// `picker` (optional): a select the page already owns (Council's app.js builds
// it, remembers the choice and offers Whisper / Cohere / Claude). Without one
// this builds its own two-choice select and remembers it itself.
window.initClaudeDictation = function ({mic,input,onChange,toast,isWhisperBusy=()=>false,picker=null}) {
  if (!picker && document.getElementById('dictation-engine')) return;
  let select=picker;
  if(!select){
    select=document.createElement('select');
    select.id='dictation-engine'; select.setAttribute('aria-label','Dictation engine');
    select.title='Claude sends audio to Anthropic. Whisper runs on this Mac.';
    select.innerHTML='<option value="whisper">Whisper</option><option value="claude">Claude live (test)</option>';
    select.style.cssText='max-width:150px;background:transparent;color:inherit;border:1px solid currentColor;border-radius:6px;padding:4px;font:inherit;font-size:12px';
    mic.after(select);
    const preferenceKey='botference.dictation-engine';
    try { const saved=localStorage.getItem(preferenceKey); if(saved==='claude'||saved==='whisper')select.value=saved; } catch {}
    select.addEventListener('change',()=>{try{localStorage.setItem(preferenceKey,select.value);}catch{}});
  }
  let phase='idle',socket,stream,context,source,node,mute,timer,snapshot,lastText='',settled=false,generation=0,flushDone;
  function display(text) {
    if(!snapshot)return;
    text=String(text||'').replace(/\s*\n\s*/g,' ').trim();lastText=text;
    const before=snapshot.value.slice(0,snapshot.a),after=snapshot.value.slice(snapshot.b);
    const prefix=before&&!/\s$/.test(before)?' ':'';
    const suffix=after&&!/^\s/.test(after)?' ':'';
    input.value=text?before+prefix+text+suffix+after:snapshot.value;
    const caret=(before+prefix+text).length;
    if(text)input.setSelectionRange(caret,caret);
    onChange();
  }
  function state(mode){
    phase=mode;select.disabled=mode!=='idle';
    mic.classList.toggle('recording',mode==='recording');mic.classList.toggle('transcribing',mode==='starting'||mode==='finishing');
    mic.title=mode==='recording'?'tap to finish Claude dictation':mode==='idle'?'tap to dictate':'preparing or finalizing Claude dictation…';
    mic.setAttribute('aria-pressed',String(mode==='recording'));
    input.readOnly=mode!=='idle';
    const hint=document.querySelector('.composer-hint');
    if(hint){
      if(mode!=='idle'&&!hint.dataset.claudeOriginal)hint.dataset.claudeOriginal=hint.textContent;
      hint.textContent=mode==='starting'?'Preparing Claude…':mode==='recording'?'Listening · tap mic to finish · Esc to cancel':mode==='finishing'?'Finishing transcript…':hint.dataset.claudeOriginal||hint.textContent;
      if(mode==='idle')delete hint.dataset.claudeOriginal;
    }
  }
  function releaseAudio(){
    clearTimeout(timer);node?.disconnect();source?.disconnect();mute?.disconnect();
    stream?.getTracks().forEach(t=>t.stop());context?.close().catch(()=>{});
    node=source=mute=stream=context=null;
  }
  function clean(){generation++;flushDone?.();flushDone=null;releaseAudio();socket?.close();socket=null;state('idle');onChange();}
  function fail(message){
    if(settled)return;settled=true;
    if(snapshot)input.value=snapshot.value;
    clean();toast(message+' — Whisper is still available');
  }
  function cancel(){
    if(phase==='idle')return;
    settled=true;socket?.readyState===1&&socket.send('{"op":"cancel"}');
    if(snapshot)input.value=snapshot.value;
    clean();
  }
  async function start(){
    const run=++generation;
    const stale=()=>run!==generation;
    state('starting');settled=false;lastText='';
    snapshot={value:input.value,a:input.selectionStart??input.value.length,b:input.selectionEnd??input.value.length};
    try{
      const acquired=await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
      if(stale()){acquired.getTracks().forEach(t=>t.stop());return;}
      stream=acquired;
      // Pin the physical device before the Mac worker selects its virtual input.
      const track=stream.getAudioTracks()[0];
      const devices=await navigator.mediaDevices.enumerateDevices();
      if(stale())return;
      const chosen=devices.find(d=>d.kind==='audioinput'&&d.deviceId!=='default'&&d.deviceId!=='communications'&&(d.deviceId===track.getSettings().deviceId||(d.label&&track.label.includes(d.label))));
      if(chosen)await track.applyConstraints({deviceId:{exact:chosen.deviceId}});
      if(stale())return;
      const audioContext=context=new AudioContext();await audioContext.resume();
      if(stale())return;
      await audioContext.audioWorklet.addModule('/assets/dictation-pcm.js');
      if(stale())return;
      source=context.createMediaStreamSource(stream);
      node=new AudioWorkletNode(context,'dictation-pcm');mute=context.createGain();mute.gain.value=0;
      source.connect(node);node.connect(mute);mute.connect(context.destination);
      socket=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws?dictation=claude');
      socket.onopen=()=>{if(!stale())socket.send(JSON.stringify({op:'start',sampleRate:audioContext.sampleRate}));};
      node.port.onmessage=e=>{
        if(stale())return;
        if(e.data==='finished'){flushDone?.();flushDone=null;return;}
        if(!['recording','finishing'].includes(phase)||socket?.readyState!==1)return;
        if(socket.bufferedAmount>512*1024)return fail('Audio connection is too slow');
        const bytes=new Uint8Array(e.data);let raw='';
        for(let i=0;i<bytes.length;i++)raw+=String.fromCharCode(bytes[i]);
        socket.send(JSON.stringify({op:'audio',pcm:btoa(raw)}));
      };
      socket.onmessage=e=>{
        if(stale())return;
        let m;try{m=JSON.parse(e.data);}catch{return fail('Invalid transcription response');}
        if(m.type==='listening'){clearTimeout(timer);state('recording');timer=setTimeout(stop,179000);}
        else if(m.type==='partial')display(m.text);
        else if(m.type==='final'){
          settled=true;display(m.text);clean();input.focus();
          if(!lastText)toast('No speech was heard');
        }else if(m.type==='error')fail(m.error||'Claude dictation failed');
      };
      socket.onerror=()=>{if(!stale())fail('Claude connection failed');};
      socket.onclose=()=>{if(!stale()&&!settled)fail('Claude connection closed');};
      timer=setTimeout(()=>fail('Claude did not become ready'),40000);
    }catch(e){if(!stale())fail(e.message||'Could not start microphone');}
  }
  async function stop(){
    if(phase!=='recording')return;
    const run=generation;
    state('finishing');clearTimeout(timer);
    // Include the last partial audio block before asking Claude to finalize.
    await new Promise(resolve=>{flushDone=resolve;node.port.postMessage('finish');timer=setTimeout(resolve,250);});
    if(run!==generation)return;
    flushDone=null;releaseAudio();
    if(socket?.readyState===1)socket.send('{"op":"stop"}');else fail('Claude connection closed');
    timer=setTimeout(()=>fail('Claude did not finalize'),40000);
  }
  mic.addEventListener('click',e=>{
    if(select.value!=='claude'||isWhisperBusy())return;
    e.stopImmediatePropagation();if(phase==='idle')start();else if(phase==='recording')stop();else if(phase==='starting')cancel();
  },true);
  document.addEventListener('keydown',e=>{
    if(phase==='idle')return;
    if(e.key==='Escape'){e.preventDefault();e.stopImmediatePropagation();cancel();}
    if(e.key==='Enter'){e.preventDefault();e.stopImmediatePropagation();}
  },true);
  document.getElementById('send')?.addEventListener('click',e=>{if(phase!=='idle'){e.preventDefault();e.stopImmediatePropagation();}},true);
  window.addEventListener('pagehide',cancel);
  window.addEventListener('hashchange',cancel);
  return {get active(){return phase!=='idle';},cancel,select};
};
