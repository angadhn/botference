// Cloudflare Access sign-in for a hosted companion.
//
// With Access in front of the tunnel, Cloudflare asks each person for an emailed one-time code and passes
// every allowed request on with a signed token in the Cf-Access-Jwt-Assertion header. This file is the
// companion's half: read the settings, check that token on EVERY request (the companion can also be
// reached around Cloudflare, so it trusts nothing else: no cookie, no other header, no path), and turn
// a good token into one standing, owner or guest, by the person's email.
//
// How a hosted companion knows who is asking is ONE named setting, HOSTED_AUTH (hosted.mjs reads it):
//   password  today's behaviour: the shared passwords, the login page, the cookie. Access is not asked.
//   access    only a valid Access token is accepted. The password routes, the login page and the
//             cookie are off, and a Bearer password is ignored.
//   either    a transition mode, TEMPORARY: a valid token is used when one is present, otherwise the
//             password path applies. It exists so the owner can move over without being locked out.
//
// What a request's token comes to is one of ACCESS_VERDICTS, worked out by one function (verdictFor):
//   absent    no token (the request did not come through Access)
//   invalid   a token that fails any check, or a service token that carries no person
//   service   a valid service token (no email, `common_name`): refused, it is a password under another name
//   unlisted  a valid person whose email is neither the owner's nor a collaborator's
//   owner     a valid person: the owner's email
//   guest     a valid person: a collaborator's email
//
// Only node:crypto is used. Every failure is the same answer to the caller: nothing says which check
// failed, and the token, the settings and the emails are never logged or sent to a client.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { secretsDir } from '../shared/secrets.mjs';
// The token checking itself (key list, key cache, the RS256 checks) is shared with the council and the review hub:
// frontends/shared/access-verify.mjs. Re-exported here so the companion's own names do not change.
import {
  AccessConfigError, ACCESS_HEADER, SKEW_SECONDS, JWKS_TTL_MS, JWKS_STALE_OK_MS, JWKS_REFETCH_MIN_MS, JWKS_TIMEOUT_MS,
  sameText, defaultGet, fetchKeys, KEY_CACHE_STATES, newKeyCache, keyCacheState, checkAccessToken, verifyAccessToken,
} from '../shared/access-verify.mjs';
export {
  AccessConfigError, ACCESS_HEADER, SKEW_SECONDS, JWKS_TTL_MS, JWKS_STALE_OK_MS, JWKS_REFETCH_MIN_MS, JWKS_TIMEOUT_MS,
  sameText, defaultGet, fetchKeys, KEY_CACHE_STATES, newKeyCache, keyCacheState, checkAccessToken, verifyAccessToken,
};

export const HOSTED_AUTH = Object.freeze(['password', 'access', 'either']);
export const ACCESS_VERDICTS = Object.freeze(['absent', 'invalid', 'service', 'unlisted', 'owner', 'guest']);
export const ACCESS_FILE = 'plugin-access.json';

const asciiLower = s => String(s).replace(/[A-Z]/g, c => c.toLowerCase());
// ---- the settings --------------------------------------------------------
export function parseHostedAuth(v) {
  if (v === undefined || v === null || v === '') return 'password';
  if (typeof v === 'string' && HOSTED_AUTH.includes(v)) return v;
  throw new AccessConfigError(`hosted_auth must be one of ${HOSTED_AUTH.join(', ')}`);
}
export const handleBase = email => String(email).split('@')[0].toLowerCase().replace(/[^\w-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const EMAIL = /^[\x21-\x7e]+@[\x21-\x7e]+\.[\x21-\x7e]+$/;
const TEAM = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/**
 * The validated settings for access/either, from the parsed JSON file. Throws AccessConfigError naming
 * what is missing or wrong (never its value).
 *   -> { team, aud, owner, people: Map(email -> { standing, handle }), certsUrl }
 * `ownerHandle` is the owner's own name on messages; a collaborator may not take it.
 */
export function buildAccessConfig(raw, { ownerHandle = '' } = {}) {
  const missing = [];
  const r = raw && typeof raw === 'object' ? raw : {};
  const team = typeof r.team === 'string' ? asciiLower(r.team.trim()) : '';
  if (!team) missing.push('team (the Cloudflare team domain)');
  else if (!TEAM.test(team)) throw new AccessConfigError('team must be a plain host name such as myteam.cloudflareaccess.com, with no scheme or path');
  const aud = typeof r.aud === 'string' ? r.aud.trim() : '';
  if (!aud) missing.push('aud (the Access application AUD tag)');
  else if (!/^[A-Za-z0-9_-]{8,128}$/.test(aud)) throw new AccessConfigError('aud does not look like an application AUD tag');
  const ownerEmail = typeof r.owner_email === 'string' ? asciiLower(r.owner_email) : '';
  if (!ownerEmail) missing.push("owner_email (the owner's email)");
  else if (!EMAIL.test(ownerEmail)) throw new AccessConfigError('owner_email is not a plain ASCII email address');
  // the browser extension's id(s): with Access the browser's cookie is the credential, so which extensions may call is never "any"
  const ids = Array.isArray(r.extension_ids) ? r.extension_ids.map(x => asciiLower(String(x).trim())) : [];
  if (!ids.length) missing.push("extension_ids (the extension's id from the browser's extensions page; a list)");
  else if (!ids.every(x => /^[a-p]{32}$/.test(x))) throw new AccessConfigError('extension_ids must be 32-letter extension ids');
  if (missing.length) throw new AccessConfigError(`Cloudflare Access sign-in needs: ${missing.join('; ')}`);
  const list = r.collaborators === undefined ? [] : r.collaborators;
  if (!Array.isArray(list)) throw new AccessConfigError('collaborators must be a list');
  const people = new Map([[ownerEmail, { standing: 'owner', handle: '' }]]);
  const taken = new Set([String(ownerHandle || '').toLowerCase().replace(/[^\w-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40), 'owner']);
  for (const item of list) {
    const email = asciiLower(typeof item === 'string' ? item : item && item.email);
    if (!EMAIL.test(email)) throw new AccessConfigError('a collaborator entry is not a plain ASCII email address');
    if (people.has(email)) throw new AccessConfigError('an email is listed twice in the access settings');
    let handle = typeof item === 'object' && item && item.handle !== undefined ? handleBase(item.handle) : handleBase(email);
    const given = typeof item === 'object' && item && item.handle !== undefined;
    if (given && !handle) throw new AccessConfigError('a collaborator handle has no usable characters');
    if (!handle || (!given && taken.has(handle))) handle = `${handle || 'guest'}-${createHash('sha256').update(email).digest('hex').slice(0, 4)}`;
    if (taken.has(handle)) throw new AccessConfigError('two people would share one handle in the access settings');
    taken.add(handle);
    // `alt`: the name used instead if the owner ever takes this one (a rename after start-up)
    people.set(email, { standing: 'guest', handle, alt: `${handle}-${createHash('sha256').update(email).digest('hex').slice(0, 4)}` });
  }
  let certsUrl = `https://${team}/cdn-cgi/access/certs`;
  // The key list's address is the team's, always, over https. A different one is honoured only when the process was started for a
  // test (PLUGIN_ACCESS_TEST_CERTS=1): in production the setting is refused, so a changed settings file cannot point the checks at
  // keys of its own choosing, and never over plain http.
  if (r.certs_url_for_tests !== undefined) {
    if (process.env.PLUGIN_ACCESS_TEST_CERTS !== '1') throw new AccessConfigError('certs_url_for_tests is not accepted outside tests');
    if (typeof r.certs_url_for_tests !== 'string' || !/^https?:\/\//.test(r.certs_url_for_tests)) throw new AccessConfigError('certs_url_for_tests must be an http(s) address');
    certsUrl = r.certs_url_for_tests;
  }
  return { team, aud, owner: ownerEmail, people, certsUrl, extensionIds: [...new Set(ids)] };
}

/**
 * The mode and (for access/either) the settings, from the secrets directory. Called once at start.
 * A missing file means `password`. A file that cannot be read or parsed refuses to start.
 */
export function loadHostedAuth({ dir = secretsDir(), ownerHandle = '' } = {}) {
  const file = path.join(dir, ACCESS_FILE);
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e && e.code === 'ENOENT') return { mode: 'password', config: null, file };
    throw new AccessConfigError(`the access settings file could not be read as JSON (${ACCESS_FILE} in the secrets folder)`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AccessConfigError(`${ACCESS_FILE} must hold one JSON object`);
  const mode = parseHostedAuth(raw.hosted_auth);
  return { mode, config: mode === 'password' ? null : buildAccessConfig(raw, { ownerHandle }), file };
}
/** The ONE place a checked token becomes a verdict. -> { verdict, handle?, expiresAt? } */
export function verdictFor(checked, config) {
  if (checked === null) return { verdict: 'absent' };
  if (checked.why === 'service') return { verdict: 'service' };
  if (checked.why !== 'ok') return { verdict: 'invalid' };
  const person = config.people.get(asciiLower(checked.claims.email));
  if (!person) return { verdict: 'unlisted' };
  return { verdict: person.standing, handle: person.handle, alt: person.alt, expiresAt: checked.claims.exp * 1000 };
}

// ---- the verifier a hosted companion holds ---------------------------------
// A request's verdict is worked out once, before the request is routed (the routes ask synchronously),
// and kept beside the request, never on a shared field.
const verdicts = new WeakMap();
export const verdictOfRequest = req => verdicts.get(req) || { verdict: 'absent' };

export function createAccess(config, { now = () => Date.now(), get = defaultGet } = {}) {
  const cache = newKeyCache();
  async function resolve(req) {
    const raw = req.headers[ACCESS_HEADER];
    const v = verdictFor(raw === undefined ? null : await checkAccessToken(Array.isArray(raw) ? raw.join(',') : raw, config, { now, cache, get }), config);
    verdicts.set(req, v);
    return v;
  }
  return { resolve, cache };
}

// ---- a long-lived connection's standing record ------------------------------
// A stream or socket is judged once, at connect, and that judgement is a record: who it is and until when.
// An event is delivered only to a record that is still live, and the heartbeat closes the ones that are not,
// so a connection never outlives the token that opened it (the client reconnects with a fresh one).
export const connectionRecord = (standing, expiresAt = Infinity) => ({ standing, expiresAt });
export const connectionLive = (rec, now = Date.now()) => !!rec && now < rec.expiresAt;
