// live-ticket.mjs — a short-lived, single-use, signed ticket that lets the
// owner's hosted Hub page (another origin) open ONE live-dictation WebSocket
// to this Mac. A browser cannot put headers on a WebSocket, and the Hub's page
// has no Council cookie, so the ticket rides the query string:
//
//   1. The Hub's own function (owner-only: Cloudflare Access token, Origin,
//      action token) mints a ticket with mintTicket() and the hub-link key it
//      already holds (BLYG_HUB_STUDIO_KEY = "<key id>.<secret>").
//   2. The page opens  wss://<companion host>/hub-link/live?ticket=<ticket>
//   3. The companion checks it (verifyTicket: signature, key id, expiry, the
//      page's Origin = the paired hub_origin) and pipes the socket to Council
//      on 127.0.0.1, where the Cohere worker lives.
//   4. Council checks it again and spends it (createTicketBook: single use).
//
// THE KEY is never the hub-link secret itself: it is derived from it
// (HMAC-SHA256(secret, TICKET_KEY_LABEL)), so a ticket can never be mistaken
// for a signed hub-link request, nor the reverse. No new secret to keep.
//
// FORMAT  lt1.<key id>.<exp unix s>.<nonce 32 hex>.<sig 64 hex>
//         sig = HMAC-SHA256(ticket key, "lt1\n<key id>\n<exp>\n<nonce>\n<origin>")
// Pure node:crypto (+ node:fs for readTicketKey): the Hub vendors this file
// unchanged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const TICKET_VERSION = 'lt1';
export const TICKET_KEY_LABEL = 'botference live-dictation ticket key v1';
export const TICKET_LIMITS = Object.freeze({
  ttlSec: 60,           // a minted ticket's life
  maxAheadSec: 120,     // an exp further ahead than this is refused (a clock skew allowance included)
  bookMax: 1000,        // spent tickets remembered (until they expire anyway)
});
const KEY_ID_RE = /^[0-9a-f]{8}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;
const TICKET_RE = /^lt1\.([0-9a-f]{8})\.(\d{10})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;

const ticketKey = secret => crypto.createHmac('sha256', Buffer.from(String(secret), 'base64url')).update(TICKET_KEY_LABEL).digest();
const toSign = (kid, exp, nonce, origin) => `${TICKET_VERSION}\n${kid}\n${exp}\n${nonce}\n${origin}`;
const sign = (secret, kid, exp, nonce, origin) => crypto.createHmac('sha256', ticketKey(secret)).update(toSign(kid, exp, nonce, origin)).digest('hex');
const sameHex = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

/** key: { key_id, secret } (or the Hub's "<key id>.<secret>" string); origin: the Hub's https origin. */
export function mintTicket(key, origin, { nowSec = Math.floor(Date.now() / 1000), ttlSec = TICKET_LIMITS.ttlSec, nonce = crypto.randomBytes(16).toString('hex') } = {}) {
  const k = typeof key === 'string' ? { key_id: key.split('.')[0], secret: key.split('.').slice(1).join('.') } : key;
  if (!k || !KEY_ID_RE.test(String(k.key_id)) || !B64URL_RE.test(String(k.secret || ''))) throw new Error('live ticket: no usable key');
  if (!/^https:\/\/[^/\s]+$/.test(String(origin))) throw new Error('live ticket: origin must be an https origin');
  const exp = nowSec + ttlSec;
  return `${TICKET_VERSION}.${k.key_id}.${exp}.${nonce}.${sign(k.secret, k.key_id, exp, nonce, origin)}`;
}

/** → { ok: true, nonce, exp } | { ok: false, why } — why is a short code for the log, never shown with the ticket. */
export function verifyTicket(ticket, { key, origin, nowSec = Math.floor(Date.now() / 1000) }) {
  const m = TICKET_RE.exec(String(ticket || ''));
  if (!m) return { ok: false, why: 'shape' };
  const [, kid, expS, nonce, sig] = m;
  if (!key || !key.hub_origin) return { ok: false, why: 'no-key' };
  if (kid !== key.key_id) return { ok: false, why: 'key-id' };
  if (String(origin || '') !== key.hub_origin) return { ok: false, why: 'origin' };
  if (!sameHex(sig, sign(key.secret, kid, expS, nonce, key.hub_origin))) return { ok: false, why: 'signature' };
  const exp = Number(expS);
  if (exp < nowSec) return { ok: false, why: 'expired' };
  if (exp > nowSec + TICKET_LIMITS.maxAheadSec) return { ok: false, why: 'too-far-ahead' };
  return { ok: true, nonce, exp };
}

/** Spent tickets (single use), in memory. A restart forgets them; a ticket lives a minute. */
export function createTicketBook({ max = TICKET_LIMITS.bookMax, nowSec = () => Math.floor(Date.now() / 1000) } = {}) {
  const spent = new Map();   // nonce → exp
  return {
    /** true the first time a nonce is spent, false after (or when the book is full of live tickets). */
    spend(nonce, exp) {
      const now = nowSec();
      for (const [n, e] of spent) if (e < now) spent.delete(n);
      if (spent.has(nonce) || spent.size >= max) return false;
      spent.set(nonce, exp);
      return true;
    },
    get size() { return spent.size; },
  };
}

/** The paired hub-link key from the secrets folder (written by `botference hub-link pair`), or null.
 *  Read at every use: pairing, rotating or `off` take effect at once. */
export function readTicketKey(dir) {
  let k;
  try { k = JSON.parse(fs.readFileSync(path.join(dir, 'hub-link.json'), 'utf8')); } catch { return null; }
  if (!k || !KEY_ID_RE.test(String(k.key_id)) || !B64URL_RE.test(String(k.secret)) || Buffer.from(String(k.secret), 'base64url').length !== 32) return null;
  if (!/^https:\/\/[^/\s]+$/.test(String(k.hub_origin))) return null;
  return { key_id: k.key_id, secret: k.secret, hub_origin: k.hub_origin };
}
