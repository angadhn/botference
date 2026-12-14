// Cloudflare Access: checking the token a request carries, and how a service says which way it signs people in.
//
// This file depends on node:crypto, node:fs and node:path only, on purpose: the health app (a separate project) keeps a
// plain copy of it, so there is ONE verifier to read and the copy is a file copy, not a rewrite.
//
// With Access in front of a tunnel, Cloudflare asks for an emailed one-time code and passes every allowed request on with a
// signed token in the Cf-Access-Jwt-Assertion header. A service that is also reachable around Cloudflare trusts nothing but that
// token: signature (RS256, the team's keys), issuer = the team domain, audience = this application's tag, expiry.
//
// HOW A SERVICE SIGNS PEOPLE IN is ONE named list, AUTH_MODES, kept in ONE field of a ServiceAuth, changed through ONE
// function (setMode) that refuses anything not in the list:
//   open      no sign-in at all: the service is not hosted (or was started with its gate off), and is reached on this machine only
//   password  today's behaviour: the service's own password, page and cookie. Access is not asked.
//   access    a valid Access token for the configured team and audience, naming one of the owner emails, signs the request in.
//             The service's own password page is off for the tunnel; what a service still lets in WITHOUT a token (the machine
//             callers that keep their own credential, the machine itself) is that service's own short, named list.
//
// What one request's token comes to is one of TOKEN_VERDICTS, worked out by one function (tokenVerdict):
//   absent   no token (the request did not come through Access)
//   invalid  a token that fails any check
//   service  a valid service token (`common_name`, no person): it signs nobody in
//   other    a valid person whose email is not an owner email (the Access policy may be wider than "the owner")
//   owner    a valid person whose email is an owner email
// Every failure is the same answer to the caller: nothing says which check failed; tokens and settings are never logged.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export const AUTH_MODES = Object.freeze(['open', 'password', 'access']);
export const SETTINGS_MODES = Object.freeze(['password', 'access']);   // what a settings file may ask for: never `open`
export const TOKEN_VERDICTS = Object.freeze(['absent', 'invalid', 'service', 'other', 'owner']);
export const ACCESS_HEADER = 'cf-access-jwt-assertion';
export const SKEW_SECONDS = 60;           // for nbf and iat; exp is strict (a stream is closed AT exp)
export const JWKS_TTL_MS = 10 * 60_000;   // keys are fresh this long
export const JWKS_STALE_OK_MS = 24 * 3600_000; // if Cloudflare's key list is down, keys this old still verify
export const JWKS_REFETCH_MIN_MS = 30_000; // an unknown key id never makes us fetch more often than this
export const JWKS_TIMEOUT_MS = 3000;
const JWKS_MAX_BYTES = 64 * 1024;
const MAX_TOKEN_CHARS = 8192;
const B64URL = /^[A-Za-z0-9_-]+$/;

export class AccessConfigError extends Error { }

const asciiLower = s => String(s).replace(/[A-Z]/g, c => c.toLowerCase());
export function sameText(a, b) {
  return timingSafeEqual(createHash('sha256').update(String(a)).digest(), createHash('sha256').update(String(b)).digest());
}
const parseJson = b64 => {
  try {
    const v = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
};


// ---- the team's signing keys ---------------------------------------------
export async function defaultGet(url, { timeoutMs = JWKS_TIMEOUT_MS, maxBytes = JWKS_MAX_BYTES } = {}) {
  const res = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  // bounded by BYTES, while reading: a body is never read whole before its size is known (nor trusted to say how big it is)
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) { try { await res.body?.cancel(); } catch { } throw new Error('key list too large'); }
  const chunks = [];
  let total = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) { try { await reader.cancel(); } catch { } throw new Error('key list too large'); }
      chunks.push(value);
    }
  }
  return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
}
export async function fetchKeys(url, { get = defaultGet } = {}) {
  const res = await get(url, { timeoutMs: JWKS_TIMEOUT_MS, maxBytes: JWKS_MAX_BYTES });
  if (Number(res.status) !== 200) throw new Error('key list not available');
  const doc = JSON.parse(String(res.text));
  const keys = new Map();
  for (const jwk of Array.isArray(doc && doc.keys) ? doc.keys : []) {
    if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string') continue;
    if (jwk.alg !== undefined && jwk.alg !== 'RS256') continue;
    if (jwk.use !== undefined && jwk.use !== 'sig') continue;
    try {
      const key = createPublicKey({ key: jwk, format: 'jwk' });
      if ((key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048) keys.set(jwk.kid, key);
    } catch { /* an unusable key is not a key */ }
  }
  if (!keys.size) throw new Error('no usable key');
  return keys;
}

// The key cache holds plain facts: what was fetched, when it was fetched, when a fetch was last tried, and the fetch in flight (so a crowd of
// requests shares ONE fetch). What the cache IS is worked out by one function, from those facts, and named in one list:
//   empty     nothing held and nothing being fetched
//   fresh     held, fetched less than JWKS_TTL_MS ago
//   stale     held, older than that but within JWKS_STALE_OK_MS (still verifies if Cloudflare's list is down)
//   expired   held, older than that, or the clock went backwards: trusted for nothing
//   fetching  a fetch is in flight (it takes precedence: whoever needs the list waits for it)
export const KEY_CACHE_STATES = Object.freeze(['empty', 'fresh', 'stale', 'expired', 'fetching']);
export const newKeyCache = () => ({ keys: null, at: 0, triedAt: null, inflight: null });
function heldAge(cache, t) {
  if (cache.keys === null) return 'empty';
  const age = t - cache.at;
  if (age < 0) return 'expired';
  return age < JWKS_TTL_MS ? 'fresh' : age < JWKS_STALE_OK_MS ? 'stale' : 'expired';
}
export const keyCacheState = (cache, t) => (cache.inflight ? 'fetching' : heldAge(cache, t));
async function keyFor(kid, { url, cache, now, get }) {
  const t = now();
  const held = heldAge(cache, t);                  // what is held, whether or not a fetch is also under way
  if (held === 'fresh' && cache.keys.has(kid)) return cache.keys.get(kid);
  const usable = () => (held === 'fresh' || held === 'stale') ? (cache.keys.get(kid) ?? null) : null;
  if (keyCacheState(cache, t) !== 'fetching') {
    const mayTry = cache.triedAt === null || t < cache.triedAt || t - cache.triedAt >= JWKS_REFETCH_MIN_MS;
    // a stale cache that already has the key may keep serving it between attempts; an unknown key id waits for the gap
    if (!mayTry) return usable();
    cache.triedAt = t;
    cache.inflight = fetchKeys(url, { get })
      .then(keys => { cache.keys = keys; cache.at = t; return keys; })
      .finally(() => { cache.inflight = null; });
  }
  try { return (await cache.inflight).get(kid) ?? null; }
  catch { return usable(); } // the list is down: a key we already hold still verifies, for up to JWKS_STALE_OK_MS
}

// ---- the token -------------------------------------------------------------
/**
 * Checks one token. -> { why: 'ok', claims } | { why: 'invalid' } | { why: 'service', claims }
 * (a service token is a token that is valid in every way except that it names no person.)
 */
export async function checkAccessToken(token, config, { now = () => Date.now(), cache, get = defaultGet } = {}) {
  const bad = { why: 'invalid' };
  try {
    if (typeof token !== 'string' || !config || token.length > MAX_TOKEN_CHARS) return bad;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts.every(p => B64URL.test(p))) return bad;
    const header = parseJson(parts[0]);
    // the algorithm is fixed, never read from the token: not "none", not HS256 signed with the public key
    if (!header || header.alg !== 'RS256' || typeof header.kid !== 'string' || header.kid.length > 200) return bad;
    if (header.typ !== undefined && header.typ !== 'JWT') return bad;
    if (header.crit !== undefined || header.jku !== undefined || header.jwk !== undefined || header.x5u !== undefined) return bad;
    const key = await keyFor(header.kid, { url: config.certsUrl, cache, now, get });
    if (!key) return bad;
    if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) return bad;
    const claims = parseJson(parts[1]);
    if (!claims) return bad;
    const nowS = Math.floor(now() / 1000);
    const num = v => typeof v === 'number' && Number.isFinite(v);
    if (!num(claims.exp) || claims.exp <= nowS) return bad;
    if (claims.nbf !== undefined && (!num(claims.nbf) || claims.nbf > nowS + SKEW_SECONDS)) return bad;
    if (claims.iat !== undefined && (!num(claims.iat) || claims.iat > nowS + SKEW_SECONDS)) return bad;
    if (typeof claims.iss !== 'string' || !sameText(claims.iss, `https://${config.team}`)) return bad;
    const auds = typeof claims.aud === 'string' ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
    let audOk = false;
    for (const a of auds) if (typeof a === 'string' && sameText(a, config.aud)) audOk = true; // every entry compared
    if (!audOk) return bad;
    if (claims.type !== 'app') return bad;
    if (claims.common_name !== undefined) return { why: 'service', claims };
    if (typeof claims.identity_nonce !== 'string' || claims.identity_nonce === '') return bad;
    // exact email: printable ASCII only, no trimming, only A-Z folded: no look-alike, space or zero-width character
    if (typeof claims.email !== 'string' || !/^[\x21-\x7e]+$/.test(claims.email)) return bad;
    return { why: 'ok', claims };
  } catch { return bad; } // anything unexpected, a failed key fetch included, is a refusal
}
export async function verifyAccessToken(token, config, deps) {
  const r = await checkAccessToken(token, config, deps);
  return r.why === 'ok' ? r.claims : null;
}


// ---- a service's settings --------------------------------------------------
const EMAIL = /^[\x21-\x7e]+@[\x21-\x7e]+\.[\x21-\x7e]+$/;
const TEAM = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const lower = s => String(s).replace(/[A-Z]/g, c => c.toLowerCase());

/**
 * The validated settings from a parsed settings file:
 *   { "auth": "access", "team": "<team>.cloudflareaccess.com", "aud": "<application AUD tag>", "owner_emails": ["you@example.org"] }
 * All of it is public (no secret). -> { mode, config } ; config is null in password mode. Throws AccessConfigError naming what is
 * wrong (never a value). `owner_emails` is required: the Access policy may let in more people than the owner, and a service that
 * runs commands or holds health data is the owner's alone.
 */
export function parseServiceSettings(raw, { allowTestCerts = process.env.ACCESS_TEST_CERTS === '1' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AccessConfigError('the access settings must be one JSON object');
  const mode = raw.auth === undefined ? 'password' : raw.auth;
  if (typeof mode !== 'string' || !SETTINGS_MODES.includes(mode)) throw new AccessConfigError(`auth must be one of ${SETTINGS_MODES.join(', ')}`);
  if (mode === 'password') return { mode, config: null };
  const missing = [];
  const team = typeof raw.team === 'string' ? lower(raw.team.trim()) : '';
  if (!team) missing.push('team (the Cloudflare team domain)');
  else if (!TEAM.test(team)) throw new AccessConfigError('team must be a plain host name such as myteam.cloudflareaccess.com, with no scheme or path');
  const aud = typeof raw.aud === 'string' ? raw.aud.trim() : '';
  if (!aud) missing.push('aud (the Access application AUD tag)');
  else if (!/^[A-Za-z0-9_-]{8,128}$/.test(aud)) throw new AccessConfigError('aud does not look like an application AUD tag');
  const list = Array.isArray(raw.owner_emails) ? raw.owner_emails.map(e => lower(String(e).trim())) : [];
  if (!list.length) missing.push("owner_emails (the owner's email address(es); a list)");
  else if (!list.every(e => EMAIL.test(e))) throw new AccessConfigError('owner_emails must be plain ASCII email addresses');
  if (missing.length) throw new AccessConfigError(`Cloudflare Access sign-in needs: ${missing.join('; ')}`);
  let certsUrl = `https://${team}/cdn-cgi/access/certs`;
  // the key list is the team's, over https, always; another address only in a process started for a test
  if (raw.certs_url_for_tests !== undefined) {
    if (!allowTestCerts) throw new AccessConfigError('certs_url_for_tests is not accepted outside tests');
    if (typeof raw.certs_url_for_tests !== 'string' || !/^https?:\/\//.test(raw.certs_url_for_tests)) throw new AccessConfigError('certs_url_for_tests must be an http(s) address');
    certsUrl = raw.certs_url_for_tests;
  }
  return { mode, config: { team, aud, certsUrl, owners: new Set(list) } };
}

/** Reads the settings file. No file means password mode; a file that cannot be read or parsed refuses (the caller exits). */
export function loadServiceSettings(file, opts) {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { mode: 'password', config: null, file };
    throw new AccessConfigError(`the access settings file could not be read as JSON (${path.basename(file)})`);
  }
  return { ...parseServiceSettings(raw, opts), file };
}

// ---- one request's verdict ---------------------------------------------------
/** The ONE place a checked token becomes a verdict. */
export function tokenVerdict(checked, config) {
  if (checked === null) return 'absent';
  if (checked.why === 'service') return 'service';
  if (checked.why !== 'ok') return 'invalid';
  return config.owners.has(lower(checked.claims.email)) ? 'owner' : 'other';
}

// ---- how one service signs people in -----------------------------------------
/**
 * The service's auth: ONE field (`state.mode`), read by mode(), changed only by setMode(), which refuses a mode that is not in
 * AUTH_MODES, refuses `access` without settings, and refuses to leave `access` for `open` (a service that signs in through Access
 * never quietly becomes open). A request's token is checked once, before the request is routed
 * (resolve), and the verdict is kept beside the request, never on a shared field.
 */
export function createServiceAuth({ mode = 'password', config = null, now = () => Date.now(), get = defaultGet } = {}) {
  const state = { mode: 'open', config: null };
  const cache = newKeyCache();
  const verdicts = new WeakMap();
  function setMode(next, nextConfig = state.config) {
    if (typeof next !== 'string' || !AUTH_MODES.includes(next)) throw new AccessConfigError(`auth must be one of ${AUTH_MODES.join(', ')}`);
    if (state.mode === 'access' && next === 'open') throw new AccessConfigError('a service in access mode may not become open');
    if (next === 'access' && !nextConfig) throw new AccessConfigError('access mode needs the Access settings (team, aud, owner_emails)');
    state.config = next === 'access' ? nextConfig : null;
    state.mode = next;
    return state.mode;
  }
  setMode(mode, config);
  async function resolve(req) {
    if (state.mode !== 'access') { verdicts.set(req, 'absent'); return 'absent'; } // open and password: Access is not asked
    const raw = req.headers['cf-access-jwt-assertion'];
    const checked = raw === undefined ? null : await checkAccessToken(Array.isArray(raw) ? raw.join(',') : raw, state.config, { now, cache, get });
    const v = state.mode === 'access' ? tokenVerdict(checked, state.config) : 'absent';
    verdicts.set(req, v);
    return v;
  }
  return {
    mode: () => state.mode,
    setMode,
    resolve,
    verdictOf: req => verdicts.get(req) || 'absent',
    isOwner: req => state.mode === 'access' && (verdicts.get(req) || 'absent') === 'owner',
    cache,
  };
}
