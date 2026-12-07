#!/usr/bin/env node
// Explicit real-model check of Cohere live dictation (not part of the suites):
// starts its own broker (THIS loads a model copy in this process's worker, so
// do not run it beside a busy Council on a small machine), a local WS server
// with the same /ws?dictation=cohere wiring as Council, and streams a clip as
// 16 kHz float32 frames in real time. Prints each partial/final with its time.
//
//   node frontends/plugin/test/cohere-live-real.mjs clip.f32   (raw f32le 16 kHz mono; e.g. say + ffmpeg -f f32le)
//   options: --fast (stream as fast as possible) --batch-at=<s> (send a batch clip mid-stream)
import fs from 'node:fs';
import http from 'node:http';
import { attachWs } from '../../review/ws.mjs';
import { attachCohereLive } from '../../shared/cohere-live.mjs';
import { createCohereBroker, cohereConfig } from '../../shared/cohere-transcribe.mjs';
import { wsConnect } from './ws-client.mjs';

const file = process.argv[2];
const fast = process.argv.includes('--fast');
const batchAt = Number((process.argv.find(a => a.startsWith('--batch-at=')) || '').split('=')[1] || 0);
const batchWav = (process.argv.find(a => a.startsWith('--batch-wav=')) || '').split('=')[1];
const pcm = new Float32Array(new Uint8Array(fs.readFileSync(file)).buffer);
const broker = createCohereBroker({ ...cohereConfig(), idleMs: 0 });
let t0 = Date.now();
const at = () => ((Date.now() - t0) / 1000).toFixed(2);
console.log('loading model…');
await broker.warm();
console.log(`worker ${broker.state} in ${at()} s`);
const server = http.createServer((q, r) => r.end());
attachWs(server, { path: '/ws', onOpen: ws => attachCohereLive(ws, { broker }) });
await new Promise(r => server.listen(0, '127.0.0.1', r));
const c = await wsConnect({ port: server.address().port, path: '/ws?dictation=cohere' });
let sent = 0;
const finals = [];
c.onmessage = m => {
  const audio = (sent / 16000).toFixed(2);
  if (m.type === 'final') finals.push(m.text);
  if (m.type !== 'partial' || m.text) console.log(`${at()}s wall · ${audio}s sent · ${m.type}${m.took_ms ? ` (${m.took_ms} ms)` : ''}${m.text !== undefined ? ': ' + m.text : ''}`);
};
c.send(JSON.stringify({ op: 'start', sampleRate: 16000 }));
await new Promise(r => { const i = setInterval(() => { if (c.messages.some(m => m.type === 'listening')) { clearInterval(i); r(); } }, 20); });
t0 = Date.now();
const BLOCK = 2048;
let batchDone = !batchAt;
for (let i = 0; i < pcm.length; i += BLOCK) {
  const part = pcm.slice(i, i + BLOCK);
  c.send(JSON.stringify({ op: 'audio', pcm: Buffer.from(part.buffer).toString('base64') }));
  sent += part.length;
  if (!batchDone && sent / 16000 >= batchAt && batchWav) {
    batchDone = true;
    const b0 = Date.now();
    broker.transcribe({ wav: batchWav }).then(r => console.log(`${at()}s wall · BATCH clip answered in ${Date.now() - b0} ms: ${r.ok ? r.text.slice(0, 60) : r.code}`), e => console.log(`BATCH refused: ${e.code}`));
  }
  if (!fast) await new Promise(r => setTimeout(r, Math.max(0, t0 + (sent / 16000) * 1000 - Date.now())));
}
const stopAt = Date.now();
console.log(`${at()}s wall · stop`);
c.send('{"op":"stop"}');
await new Promise(r => { const i = setInterval(() => { if (c.messages.some(m => m.type === 'done' || m.type === 'error')) { clearInterval(i); r(); } }, 20); });
console.log(`done ${Date.now() - stopAt} ms after stop`);
console.log('TEXT: ' + finals.join(' '));
broker.stop(); server.close(); process.exit(0);
