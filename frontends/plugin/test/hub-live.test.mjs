// The Hub's live-dictation tickets (shared/live-ticket.mjs) and the
// companion's pipe to Council (hub-live.mjs), against a stand-in Council that
// checks and spends tickets exactly as Council's /ws does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { mintTicket, verifyTicket, createTicketBook, readTicketKey, TICKET_LIMITS } from '../../shared/live-ticket.mjs';
import { createHubLive, HUB_LIVE_PATH } from '../hub-live.mjs';
import { attachWs } from '../../review/ws.mjs';
import { wsConnect } from './ws-client.mjs';

const ORIGIN = 'https://hub.example';
const key = { key_id: 'a1b2c3d4', secret: crypto.randomBytes(32).toString('base64url'), hub_origin: ORIGIN };
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-hub-live-'));
fs.writeFileSync(path.join(dir, 'hub-link.json'), JSON.stringify({ ...key, publish: 'drafts-only', created_at: 'x' }), { mode: 0o600 });

test('ticket: minted by the Hub string form, verified here; every field is bound', () => {
  const now = 1_800_000_000;
  const t = mintTicket(`${key.key_id}.${key.secret}`, ORIGIN, { nowSec: now });
  assert.match(t, /^lt1\.a1b2c3d4\.\d{10}\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
  const ok = verifyTicket(t, { key, origin: ORIGIN, nowSec: now });
  assert.equal(ok.ok, true);
  assert.equal(verifyTicket(t, { key, origin: 'https://evil.example', nowSec: now }).why, 'origin');
  assert.equal(verifyTicket(t, { key, origin: undefined, nowSec: now }).why, 'origin');
  assert.equal(verifyTicket(t, { key, origin: ORIGIN, nowSec: now + TICKET_LIMITS.ttlSec + 1 }).why, 'expired');
  assert.equal(verifyTicket(t, { key: { ...key, key_id: 'ffffffff' }, origin: ORIGIN, nowSec: now }).why, 'key-id');
  assert.equal(verifyTicket(t, { key: { ...key, secret: crypto.randomBytes(32).toString('base64url') }, origin: ORIGIN, nowSec: now }).why, 'signature');
  assert.equal(verifyTicket(t.slice(0, -1) + (t.endsWith('0') ? '1' : '0'), { key, origin: ORIGIN, nowSec: now }).why, 'signature');
  assert.equal(verifyTicket(t, { key: null, origin: ORIGIN, nowSec: now }).why, 'no-key');
  assert.equal(verifyTicket('lt1.x', { key, origin: ORIGIN, nowSec: now }).why, 'shape');
  const far = mintTicket(key, ORIGIN, { nowSec: now, ttlSec: 3600 });
  assert.equal(verifyTicket(far, { key, origin: ORIGIN, nowSec: now }).why, 'too-far-ahead');
  // the ticket key is derived, never the link secret itself: a plain HMAC with the secret does not verify
  const [, kid, exp, nonce] = t.split('.');
  const raw = crypto.createHmac('sha256', Buffer.from(key.secret, 'base64url')).update(`lt1\n${kid}\n${exp}\n${nonce}\n${ORIGIN}`).digest('hex');
  assert.equal(verifyTicket(`lt1.${kid}.${exp}.${nonce}.${raw}`, { key, origin: ORIGIN, nowSec: now }).why, 'signature');
  assert.throws(() => mintTicket(key, 'http://hub.example'), /https origin/);
  assert.throws(() => mintTicket('nonsense', ORIGIN), /no usable key/);
});

test('ticket book: single use; expired entries are forgotten', () => {
  let now = 100;
  const book = createTicketBook({ nowSec: () => now, max: 2 });
  assert.equal(book.spend('n1', 150), true);
  assert.equal(book.spend('n1', 150), false);
  assert.equal(book.spend('n2', 150), true);
  assert.equal(book.spend('n3', 150), false, 'full of live tickets: refused, not evicted');
  now = 200;
  assert.equal(book.spend('n3', 260), true);
  assert.equal(book.size, 1);
});

test('readTicketKey: the paired key, or null for missing/odd files', () => {
  assert.deepEqual(readTicketKey(dir), key);
  assert.equal(readTicketKey(path.join(dir, 'nope')), null);
  const odd = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-hub-live-odd-'));
  fs.writeFileSync(path.join(odd, 'hub-link.json'), JSON.stringify({ ...key, hub_origin: 'http://x' }));
  assert.equal(readTicketKey(odd), null);
});

// a stand-in Council: /ws?dictation=cohere&ticket=… checked and spent; echoes one message
async function standInCouncil() {
  const book = createTicketBook();
  const seen = [];
  const server = http.createServer((q, r) => r.end());
  attachWs(server, {
    path: '/ws',
    authorize: req => {
      const q = new URL(req.url, 'http://x').searchParams;
      seen.push({ origin: req.headers.origin, cookie: req.headers.cookie, cf: req.headers['cf-ray'] });
      const v = verifyTicket(q.get('ticket'), { key, origin: req.headers.origin });
      return q.get('dictation') === 'cohere' && v.ok && book.spend(v.nonce, v.exp);
    },
    onOpen(ws) { ws.send(JSON.stringify({ type: 'listening' })); ws.onmessage = t => ws.send(t); },
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, seen };
}
async function companion(councilPort) {
  const logs = [];
  const server = http.createServer((q, r) => r.end());
  server.on('upgrade', createHubLive({ keyDir: dir, councilPort, log: l => logs.push(l) }));
  // the companion's own /ws keeps working beside it, and does not destroy /hub-link/live
  attachWs(server, { path: '/ws', others: [HUB_LIVE_PATH], authorize: () => true, onOpen: ws => ws.send('{"type":"hello"}') });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, logs };
}

test('pipe: a good ticket reaches Council (handshake, both directions); reuse, wrong Origin, no ticket are refused', async t => {
  const council = await standInCouncil();
  const comp = await companion(council.port);
  t.after(() => { council.server.close(); comp.server.close(); });
  const ticket = mintTicket(key, ORIGIN);
  const c = await wsConnect({ port: comp.port, path: `${HUB_LIVE_PATH}?ticket=${ticket}`, headers: { Origin: ORIGIN, Cookie: 'CF_Authorization=x', 'CF-Ray': 'r' } });
  assert.equal(c.status, 101);
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(c.messages[0], { type: 'listening' });
  c.send('{"op":"ping"}');
  await new Promise(r => setTimeout(r, 50));
  assert.deepEqual(c.messages[1], { op: 'ping' });
  assert.equal(council.seen[0].origin, ORIGIN);
  assert.equal(council.seen[0].cookie, undefined, 'no cookie is forwarded');
  assert.equal(council.seen[0].cf, undefined, 'no Cloudflare header is forwarded');
  c.close();
  // the same ticket again: the companion lets it through (it does not spend), Council refuses it
  const again = await wsConnect({ port: comp.port, path: `${HUB_LIVE_PATH}?ticket=${ticket}`, headers: { Origin: ORIGIN } });
  assert.equal(again.status, 401);
  const evil = await wsConnect({ port: comp.port, path: `${HUB_LIVE_PATH}?ticket=${mintTicket(key, ORIGIN)}`, headers: { Origin: 'https://evil.example' } });
  assert.equal(evil.status, 401);
  const none = await wsConnect({ port: comp.port, path: HUB_LIVE_PATH, headers: { Origin: ORIGIN } });
  assert.equal(none.status, 401);
  assert.ok(comp.logs.some(l => /refused \(origin\)/.test(l)));
  assert.ok(comp.logs.every(l => !l.includes(ticket)), 'a ticket is never logged');
  const own = await wsConnect({ port: comp.port, path: '/ws' });
  assert.equal(own.status, 101, 'the companion’s own socket still works');
  own.close();
});

test('pipe: off without a paired key (404), and rate limited', async t => {
  const council = await standInCouncil();
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-hub-live-off-'));
  const server = http.createServer((q, r) => r.end());
  server.on('upgrade', createHubLive({ keyDir: empty, councilPort: council.port }));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { council.server.close(); server.close(); });
  const c = await wsConnect({ port: server.address().port, path: `${HUB_LIVE_PATH}?ticket=${mintTicket(key, ORIGIN)}`, headers: { Origin: ORIGIN } });
  assert.equal(c.status, 404);
  const comp = await companion(council.port);
  t.after(() => comp.server.close());
  const codes = [];
  for (let i = 0; i < 14; i++) codes.push((await wsConnect({ port: comp.port, path: `${HUB_LIVE_PATH}?ticket=bad`, headers: { Origin: ORIGIN } })).status);
  assert.deepEqual(codes.slice(-2), [429, 429]);
});
