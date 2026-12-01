class DictationPCM extends AudioWorkletProcessor {
  constructor(){
    super();this.buffer=new Float32Array(2048);this.at=0;this.finished=false;
    this.port.onmessage=e=>{
      if(e.data!=='finish')return;
      this.finished=true;
      if(this.at){const tail=this.buffer.slice(0,this.at);this.port.postMessage(tail.buffer,[tail.buffer]);this.at=0;}
      this.port.postMessage('finished');
    };
  }
  process(inputs){
    const channel=inputs[0]?.[0];if(!channel||this.finished)return true;
    for(const sample of channel){
      this.buffer[this.at++]=sample;
      if(this.at===this.buffer.length){this.port.postMessage(this.buffer.buffer,[this.buffer.buffer]);this.buffer=new Float32Array(2048);this.at=0;}
    }
    return true;
  }
}
registerProcessor('dictation-pcm',DictationPCM);
