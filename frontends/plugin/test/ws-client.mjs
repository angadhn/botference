// A tiny WebSocket client for tests and the live-dictation timing script: it
// sets any header (Origin included), masks its text frames like a browser, and
// reads unmasked server text frames. Not a general client.
import net from 'node:net';
import crypto from 'node:crypto';

/** → Promise<{ status, socket, send(text), messages: [], onmessage, closed: Promise }> ; status is the HTTP status of the answer. */
export function wsConnect({ port, path, headers = {}, host = '127.0.0.1' }) {
  return new Promise((resolve, reject) => {
    const s = net.connect(port, host);
    const key = crypto.randomBytes(16).toString('base64');
    let buf = Buffer.alloc(0), opened = false;
    const c = { status: 0, socket: s, messages: [], onmessage: null };
    c.closed = new Promise(r => s.on('close', r));
    c.send = text => {
      const p = Buffer.from(text); const mask = crypto.randomBytes(4);
      let head;
      if (p.length < 126) head = Buffer.from([0x81, 0x80 | p.length]);
      else if (p.length < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 0x80 | 126; head.writeUInt16BE(p.length, 2); }
      else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(p.length), 2); }
      const body = Buffer.from(p.map((b, i) => b ^ mask[i % 4]));
      s.write(Buffer.concat([head, mask, body]));
    };
    c.close = () => { try { s.write(Buffer.from([0x88, 0x80, 0, 0, 0, 0])); } catch { } s.end(); };
    s.on('error', reject);
    s.on('connect', () => {
      s.write(`GET ${path} HTTP/1.1\r\nHost: ${host}:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n`
        + Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('') + '\r\n');
    });
    s.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!opened) {
        const i = buf.indexOf('\r\n\r\n');
        if (i < 0) return;
        c.status = Number(/^HTTP\/1\.1 (\d+)/.exec(buf.slice(0, i).toString())?.[1] || 0);
        buf = buf.slice(i + 4); opened = true;
        resolve(c);
        if (c.status !== 101) return;
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f; let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.slice(off, off + len); buf = buf.slice(off + len);
        if (op === 0x1) { const m = JSON.parse(payload.toString()); c.messages.push(m); c.onmessage?.(m); }
        if (op === 0x8) s.end();
      }
    });
    s.on('close', () => { if (!opened) resolve(c); });
  });
}
