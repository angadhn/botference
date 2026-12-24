#!/usr/bin/env node
// Council web server: a browser frontend for botference PLAN mode.
// Spawns core/botference_ink_bridge.py children (same JSONL protocol the
// Ink TUI speaks), relays their events over WS/SSE, and turns browser POSTs
// into bridge input. Single-user by design: in hosted mode the password IS
// the identity (no handles, no multi-user).
//
// One bridge per OPEN CHAT (not one per server): a tab that connects with
// ?chat=<session-id> is attached to the bridge driving that chat, spawned on
// demand with an automatic /resume. Tabs on different chats run concurrent,
// independent sessions behind the same tunnel; tabs on the same chat share
// one bridge and see the same live stream.
//
// Run:    node frontends/council/server.mjs            (local, no gate)
// Flags:  --hosted   password gate (COUNCIL_PASSWORD) + rate-limited POSTs
//         --no-auth  explicitly skip the gate even when hosted (open tunnel;
//                    the UI shows a dismissible warning banner)
// Env:    PORT, BOTFERENCE_PROJECT_ROOT, BOTFERENCE_HOME, BOTFERENCE_PYTHON_BIN,
//         COUNCIL_CLAUDE_MODEL/EFFORT, COUNCIL_OPENAI_MODEL/EFFORT,
//         BOTFERENCE_COUNCIL_SYSTEM_FILE/TASK_FILE,
//         COUNCIL_MAX_CHATS (open chats kept before idle ones are parked,
//                            default 4 — never a limit on how many you open),
//         COUNCIL_BRIDGE_CMD (tests: JSON argv array replacing the python bridge)
// the active profile's dirs, before any other module reads process.env
import { PROFILE } from './profile-env.mjs';
import * as profiles from '../shared/profiles.mjs';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
// WS transport shared with the review engine: cloudflared buffers streamed
// HTTP bodies (SSE arrives header-only through tunnels), WebSockets don't
import { attachWs } from '../review/ws.mjs';
// per-agent billing: the same module Discuss uses, so one pasted key serves
// both. Only the MODE is the council's own (see COUNCIL_MODES below).
import * as keys from '../shared/keys.mjs';
import { isLocalDirect } from '../shared/local.mjs';
import { formatDictation } from '../shared/dictation-cleanup.mjs';
import { routeNote } from '../shared/note-route.mjs';
import { transcribeRequest, whisperStatus, resolveEngine } from '../shared/transcribe.mjs';
import { cohereTranscribeRequest, cohereStatus, prewarmCohere, cohereBroker } from '../shared/cohere-transcribe.mjs';
import { attachCohereLive, liveStatus } from '../shared/cohere-live.mjs';
import { verifyTicket, createTicketBook, readTicketKey } from '../shared/live-ticket.mjs';
import { secretsDir } from '../shared/secrets.mjs';
import { createServiceAuth, loadServiceSettings, AccessConfigError } from '../shared/access-verify.mjs';
import { claudeDictationStatus, attachClaudeDictation, claudeTranscribeRequest, noteTranscriptionUpload, transcriptionUploadStatus } from '../shared/claude-dictation.mjs';
import * as projectNetwork from '../shared/project-network.mjs';
import { Presence } from './presence.mjs';
import * as pageChats from './page-chats.mjs';

const COUNCIL = path.dirname(new URL(import.meta.url).pathname);
const ASSETS = path.join(COUNCIL, 'assets');
const HOME = process.env.BOTFERENCE_HOME || path.resolve(COUNCIL, '..', '..');
const ROOT = process.env.BOTFERENCE_PROJECT_ROOT || process.cwd();
const HOSTED = process.argv.includes('--hosted');
const NO_AUTH = process.argv.includes('--no-auth');
const PORT = process.env.PORT || 4187; // never the review ports (4177/4180)
const STATE = path.join(ROOT, '.botference', 'council');
fs.mkdirSync(STATE, { recursive: true });
// image uploads land under the workspace's .botference (gitignored by
// workspace convention); served back only through the auth-gated /uploads/
const UPLOADS = path.join(ROOT, '.botference', 'uploads');
const UPLOAD_MAX = 10 * 1024 * 1024; // per image
const UPLOAD_MAX_PER_MSG = 4;
// The page files a chat from its left panel ("Move to project" on every
// row), so the controller's own "where should this chat live?" question is
// turned off for every controller this server starts. Set the variable to 1
// before starting the server to have the question back.
process.env.BOTFERENCE_FILING_PROMPT ??= '0';

// --- billing: which auth each agent's CLI runs on ------------------------
// The KEYS are shared with Discuss (~/.botference/discuss-keys.json, 0600,
// write-only over any API) — a key pasted once works everywhere on this
// machine. The MODE is this server's own preference and lives in the
// workspace's council state, so putting the council on the subscription does
// not quietly retune the browser plugin. See frontends/shared/keys.mjs.
const COUNCIL_MODES = keys.modeStore(path.join(STATE, 'key-modes.json'));

const PASSWORD = process.env.COUNCIL_PASSWORD || '';
if (HOSTED && !NO_AUTH && !PASSWORD) {
  console.error('--hosted requires COUNCIL_PASSWORD (or pass --no-auth to run an open, ungated server — not recommended)');
  process.exit(1);
}

// How a hosted council signs people in is ONE named setting, AUTH (frontends/shared/access-verify.mjs AUTH_MODES):
//   open      not hosted, or --hosted --no-auth: no sign-in at all
//   password  the shared password, the login page, the cookie (the default, and today's behaviour)
//   access    a valid Cloudflare Access token for this council's application and an owner email. No login page, no cookie, no
//             second prompt. What still gets in WITHOUT a token: a request that arrived on this machine itself (isLocalDirect: the
//             same password rules as before, so Fn Dictate and the owner's own browser on the machine are unchanged) and the
//             one machine endpoint /transcribe with its Authorization header (the Shortcuts' own credential, unchanged).
// Settings: council-access.json in the secrets folder ({"auth":"access","team":…,"aud":…,"owner_emails":[…]}); no file = password.
const AUTH = (() => {
  if (!(HOSTED && !NO_AUTH)) return createServiceAuth({ mode: 'open' });   // not hosted, or --no-auth: no sign-in at all
  try {
    const { mode, config } = loadServiceSettings(path.join(secretsDir(), 'council-access.json'));
    return createServiceAuth({ mode, config });
  } catch (e) {
    if (!(e instanceof AccessConfigError)) throw e;
    console.error(`council: ${e.message}`);
    process.exit(1);
  }
})();
// --- hosted auth: in-page password gate + HMAC cookie (same machinery as the
// review frontend: stateless to validate, survives restarts, no basic-auth popup)
const AUTH_TTL_MS = 7 * 24 * 3600 * 1000;
const secretFile = path.join(STATE, '.auth-secret');
let AUTH_SECRET = '';
if (AUTH.mode() !== 'open') {
  try { AUTH_SECRET = fs.readFileSync(secretFile, 'utf8').trim(); } catch { }
  if (!AUTH_SECRET) { AUTH_SECRET = crypto.randomBytes(24).toString('hex'); fs.writeFileSync(secretFile, AUTH_SECRET); }
}
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};
function cookieOf(req, name) {
  for (const part of String(req.headers.cookie || '').split(/; */)) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
  }
  return '';
}
function validAuthCookie(req) {
  const [exp, mac] = cookieOf(req, 'council_auth').split('.');
  if (!exp || !mac || !/^\d+$/.test(exp) || Date.now() > Number(exp)) return false;
  return safeEqual(mac, crypto.createHmac('sha256', AUTH_SECRET).update(exp).digest('hex'));
}
const MACHINE_PATHS = new Set(['/transcribe']);
function passwordAuthorized(req) {
  const m = /^Basic (.+)$/.exec(req.headers.authorization || '');
  if (m) {
    const pass = Buffer.from(m[1], 'base64').toString('utf8').split(':').slice(1).join(':');
    return safeEqual(pass, PASSWORD);
  }
  return validAuthCookie(req);
}
function authorized(req) {
  if (AUTH.mode() === 'open') return true;
  if (AUTH.mode() === 'password') return passwordAuthorized(req);
  if (AUTH.isOwner(req)) return true;
  if (isLocalDirect(req)) return passwordAuthorized(req);
  // the machine endpoint keeps its own credential (an Authorization header only: never the cookie, never the page)
  if (MACHINE_PATHS.has(String(req.url || '').split('?')[0]) && /^Basic /.test(req.headers.authorization || '')) return passwordAuthorized(req);
  return false;
}
const escHtml = s => String(s ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function gatePage(next, bad) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>botference council</title>
<style>
:root { --bg:#faf7f0; --fg:#2a2419; --muted:#8a7f6d; --card:#ffffff; --line:#e7dfd1;
  --accent:#d97757; --accent-hover:#c05f3f }
@media (prefers-color-scheme: dark) {
  :root { --bg:#1a1712; --fg:#e8dfd1; --muted:#9c917e; --card:#241f18;
    --line:rgba(217,119,87,.24); --accent-hover:#e8896d }
}
body { margin:0; min-height:100vh; display:flex; align-items:center; justify-content:center;
  background:var(--bg); color:var(--fg);
  font:16px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif }
form { background:var(--card); border:1px solid var(--line); border-radius:12px;
  padding:2rem 2.2rem; width:min(22rem,88vw); box-shadow:0 2px 14px rgba(0,0,0,.1) }
h1 { font-size:1.05rem; margin:0 0 .3rem }
p { margin:.2rem 0 1.1rem; color:var(--muted); font-size:.85rem }
input[type=password] { width:100%; box-sizing:border-box; padding:.55rem .7rem; font-size:16px;
  border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--fg) }
button { margin-top:.85rem; width:100%; padding:.55rem; font-size:1rem; border:none;
  border-radius:8px; background:var(--accent); color:#fff; cursor:pointer }
button:hover { background:var(--accent-hover) }
.err { color:var(--accent); font-size:.85rem; margin:.7rem 0 0 }
</style></head><body>
<form method="POST" action="/auth">
<h1>Botference council</h1>
<p>This room is password-protected.</p>
<input type="password" name="password" placeholder="password" autocomplete="current-password" aria-label="password">
<input type="hidden" name="next" value="${escHtml(next)}">
<button>enter</button>
${bad ? '<div class="err">wrong password — try again</div>' : ''}
</form></body></html>`;
}
const safeNext = n => (n && n.startsWith('/') && !n.startsWith('//')) ? n : '/';
const GATE_HEAD = { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' };
const JSON_HEAD = { 'content-type': 'application/json', 'cache-control': 'no-store' };
function authEndpoint(req, res) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > 1e4) req.destroy(); });
  req.on('end', () => {
    const form = new URLSearchParams(body);
    const next = safeNext(form.get('next'));
    if (!safeEqual(form.get('password') || '', PASSWORD)) {
      res.writeHead(401, GATE_HEAD).end(gatePage(next, true));
      return;
    }
    const exp = String(Date.now() + AUTH_TTL_MS);
    const mac = crypto.createHmac('sha256', AUTH_SECRET).update(exp).digest('hex');
    const secure = String(req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
    res.writeHead(303, {
      'set-cookie': `council_auth=${exp}.${mac}; Max-Age=${Math.floor(AUTH_TTL_MS / 1000)}; Path=/; HttpOnly; SameSite=Lax${secure}`,
      location: next,
    }).end();
  });
}
function denied(req, res) {
  if (AUTH.mode() === 'access' && !isLocalDirect(req)) {
    // no password page here: the one way in is Cloudflare Access, and nothing says which check failed
    res.writeHead(401, JSON_HEAD).end('{"ok":false,"error":"sign in through Cloudflare Access"}');
    return;
  }
  if (req.method === 'GET' && /text\/html/.test(req.headers.accept || '')) {
    res.writeHead(401, GATE_HEAD).end(gatePage(safeNext(req.url), false));
    return;
  }
  res.writeHead(401, JSON_HEAD).end('{"ok":false,"error":"auth required"}');
}
// Live-dictation tickets from the owner's Hub (frontends/shared/live-ticket.mjs):
// signature by the paired hub-link key, the Hub's Origin, expiry, single use.
const liveTickets = createTicketBook();
function liveTicketOk(ticket, origin) {
  const v = verifyTicket(ticket, { key: readTicketKey(secretsDir()), origin });
  if (!v.ok) { console.log(`[council] live ticket refused: ${v.why}`); return false; }
  if (!liveTickets.spend(v.nonce, v.exp)) { console.log('[council] live ticket refused: spent'); return false; }
  return true;
}
// rate-limited writes (gated hosted mode only): per-IP sliding minute window
const RATE = new Map();
function rateLimited(req) {
  if (AUTH.mode() === 'open') return false;
  const ip = req.socket.remoteAddress || '?';
  const now = Date.now();
  const r = RATE.get(ip) || { n: 0, t: now };
  if (now - r.t > 60000) { r.n = 0; r.t = now; }
  r.n++; RATE.set(ip, r);
  return r.n > 60;
}

// --- one web council per workspace: pid lock (same pattern as review-chat).
// The TUI and this server each drive their OWN bridge session, so a live TUI
// only warrants a note in the console, never a refusal.
const lockFile = path.join(ROOT, '.botference', 'council-web.lock');
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
function acquireLock() {
  if (fs.existsSync(lockFile)) {
    let l = null;
    try { l = JSON.parse(fs.readFileSync(lockFile, 'utf8')); } catch { }
    if (l && l.pid !== process.pid && alive(l.pid)) {
      console.error(`another council web server is attached to this workspace (pid ${l.pid}) — close it first`);
      process.exit(1);
    }
  }
  fs.writeFileSync(lockFile, JSON.stringify({ frontend: 'council-web', pid: process.pid, started: new Date().toISOString() }));
  process.on('exit', () => { try { fs.unlinkSync(lockFile); } catch { } });
}

// --- the bridge pool ----------------------------------------------------
// One bridge child per open chat. Each bridge keeps its own event history
// (replayed to clients attaching to that chat, so a reload keeps the
// transcript) and its own subscriber sets. Consecutive text deltas of one
// stream are coalesced in the history, so replay stays small after long turns.
const HISTORY_MAX = 4000;
// Every recorded event carries `seq`, this bridge's running count, and every
// bridge an EPOCH: this server's start, the bridge, and how many times its
// history has been wiped. A page that already holds a chat up to some seq
// reconnects with ?after=<seq>&epoch=<epoch> and is sent only what came
// after it ("delta"); anything it cannot trust — another epoch, a cursor
// older than what history still holds — gets the whole history ("full").
const BOOT = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
// Not a cap: past this many live bridges, opening another chat first parks
// the least-recently-used idle, unwatched one (its process exits; reopening
// it respawns and replays from disk). If every bridge is busy or watched, the
// new chat opens anyway — refusing a chat the user clicked is never right.
const PARK_BRIDGES_AT = Math.max(1, Number(process.env.COUNCIL_MAX_CHATS) || 4);
const bridges = new Map(); // bridge id -> Bridge
let nextBridgeSeq = 1;
let primaryId = null;      // the bridge sid-less connections attach to
const presenceSse = new Set();
const presenceWs = new Set();
const SSE_HEARTBEAT_MS = Number(process.env.SSE_HEARTBEAT_MS) || 15000;
const presence = new Presence({ changed: publishPresence, root: ROOT, heartbeatMs: SSE_HEARTBEAT_MS });
function publishPresence(snapshot) {
  const json = JSON.stringify(snapshot);
  for (const res of presenceSse) res.write(`data: ${json}\n\n`);
  for (const ws of presenceWs) ws.send(json);
}
const presenceOnly = req => new URLSearchParams(String(req.url || '').split('?')[1] || '').get('scope') === 'presence';

// projects/<id>/ as a list a person reads: top level, plus one level inside
// each folder, and no further. The cap and the depth are the same defensive
// bounds core/project_store.py's contents() uses, and for the same reason —
// a project folder is somewhere files get dropped, so it may hold a checked-out
// repo or a thousand PDFs, and neither may be allowed to stall a panel.
const CONTENTS_MAX_DEPTH = 1;
const CONTENTS_MAX_ENTRIES = 400;
const CONTENTS_SKIP = new Set(['__pycache__', 'node_modules']);

function projectContents(dir, { root = dir, depth = 0, out = [] } = {}) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  entries.sort((a, b) => (a.isDirectory() === b.isDirectory() ? 0 : a.isDirectory() ? -1 : 1)
    || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name.startsWith('.') || CONTENTS_SKIP.has(e.name)) continue;
    const abs = path.join(dir, e.name);
    let st = null;
    try { st = fs.statSync(abs); } catch { continue; }
    const isDir = e.isDirectory();
    const deeper = depth < CONTENTS_MAX_DEPTH;
    out.push({
      path: path.relative(root, abs).split(path.sep).join('/'),
      name: e.name,
      dir: isDir,
      size: isDir ? 0 : st.size,
      modified: st.mtimeMs,
      depth,
      truncated: isDir && !deeper,
    });
    if (out.length >= CONTENTS_MAX_ENTRIES) return out.slice(0, CONTENTS_MAX_ENTRIES);
    if (isDir && deeper) {
      projectContents(abs, { root, depth: depth + 1, out });
      if (out.length >= CONTENTS_MAX_ENTRIES) return out.slice(0, CONTENTS_MAX_ENTRIES);
    }
  }
  return out;
}

// The projects snapshot is WORKSPACE state, not per-chat state: every bridge
// derives it from the same session files on disk, so the freshest snapshot
// from ANY bridge supersedes what every tab shows. It is pinned globally
// (never per-bridge history — replaying an old snapshot made the sidebar
// time-travel backwards on chat switches) and re-marked per receiving bridge
// so each tab still sees its OWN chat flagged active.
let latestProjects = null;
let latestProjectsFrom = null;  // bridge id that produced latestProjects
const emptySnapshot = ev =>
  !(ev.projects || []).length && !(ev.inbox_sessions || []).length && !ev.inbox_session_count;
function remarkProjects(ev, bridge, isSource = false) {
  // the emitting bridge's own tabs get the snapshot verbatim — its
  // controller's active flags and active_project_id are already theirs
  // (a project can be active while the open chat is still unfiled)
  if (isSource) return ev;
  const sid = bridge.sid || bridge.claimedSid || null;
  let activePid = '';
  const projects = (ev.projects || []).map(pr => {
    const sessions = (pr.sessions || []).map(s => ({ ...s, active: s.session_id === sid }));
    if (sessions.some(s => s.active)) activePid = pr.id;
    return { ...pr, sessions };
  });
  for (const pr of projects) pr.active = pr.id === activePid;
  return {
    ...ev,
    projects,
    inbox_sessions: (ev.inbox_sessions || []).map(s => ({ ...s, active: s.session_id === sid })),
    active_project_id: activePid,
  };
}
function publishProjects(ev, source) {
  // a fresh bridge's empty startup placeholder (emitted before its first
  // 'ready', ahead of panel hydration) must not wipe a populated sidebar in
  // every tab; post-ready empty snapshots are real (workspace emptied out)
  if (latestProjects && emptySnapshot(ev) && source && !source.startedUp()) return;
  latestProjects = ev;
  latestProjectsFrom = source ? source.id : null;
  for (const b of bridges.values()) b.broadcast(remarkProjects(ev, b, b === source), false);
}

const helloEvent = (b, replay = 'full') => ({
  type: 'hello', hosted: HOSTED, noauth: NO_AUTH,
  // what follows the hello: 'full' (the whole history) or 'delta' (only what
  // came after the page's cursor), and the cursor to keep from here on
  // (`head`, not `seq`: this event is not history and has no place in it)
  replay, epoch: b ? b.epoch() : null, head: b ? b.seq : 0,
  bridge: !!(b && b.available),
  bridge_id: b ? b.id : null,
  chat: b ? (b.sid || b.claimedSid) : null,
  resuming: !!(b && b.opening()),
  // how often the server speaks at the least: the page treats a stream silent
  // for well past this as dead (a sleeping phone's socket) and reopens it
  heartbeat_ms: SSE_HEARTBEAT_MS,
});

// A bridge process is in one of BRIDGE_PHASES, kept in this.phase and moved
// only by setPhase, which refuses a move not in BRIDGE_MOVES:
//   starting — a new process with no saved chat to open: what it says while
//              starting up IS its chat, so it is shown;
//   opening  — a new process told to open a saved chat (the spawn-time
//              /resume): what it says while starting up belongs to a
//              throwaway chat, so it is held back — never shown, never kept
//              (it used to flash on screen before the saved chat was drawn);
//   resuming — start-up is over and the saved chat is being drawn;
//   idle     — the chat is open and waiting for a message;
//   working  — the chat is open and a message is being answered (between an
//              input sent and the next ready);
//   closed   — the end: the process exited, its stream ended, or it was
//              retired. Reached from every other phase (close), left never;
//              anything a closed bridge's process still prints is ignored.
// Whether a bridge can be written to (available) is read from the phase, not
// kept beside it: a started process that is not closed.
// A message sent while still 'starting' moves it straight to 'working'. The
// spawn-time /resume is a turn in flight while 'opening', so an opening
// bridge, like a working one, counts as mid-turn (midTurn) and is never
// evicted; 'resuming' does not, as before.
export const BRIDGE_PHASES = ['starting', 'opening', 'resuming', 'idle', 'working', 'closed'];
export const BRIDGE_MOVES = new Set([
  'starting>idle', 'starting>working', 'opening>resuming', 'resuming>idle',
  'idle>working', 'working>idle',
  ...['starting', 'opening', 'resuming', 'idle', 'working'].map(p => p + '>closed'),
]);

export class Bridge {
  constructor(claimedSid = null) {
    this.id = 'b' + nextBridgeSeq++;
    this.proc = null;
    this.permTimer = null;
    this.choiceTimer = null;
    // which chat this bridge drives: claimedSid is the attach target while a
    // spawn-time /resume is in flight; sid is authoritative, learned from the
    // bridge's own 'projects' events (the session flagged active)
    this.sid = null;
    this.claimedSid = claimedSid;
    this.phase = claimedSid ? 'opening' : 'starting';
    this.networkProject = '';
    this.lastUsed = Date.now();
    // completion_context is pinned outside history: the bridge emits it once
    // at startup, so leaving it in a buffer that gets wiped on chat switches
    // and front-trimmed in long chats means late-connecting clients lose
    // slash-command autocomplete. It is replayed to every client on connect.
    this.pinnedCtx = null;
    // the chat's latest status (title, models, efforts, context), merged from
    // every status event: a top-up starts after the last one, so it is sent
    // on every connect, outside history and without a seq
    this.pinnedStatus = null;
    this.history = [];
    // the replay cursor (see BOOT): seq counts recorded events, gen counts
    // wipes, trimmedThrough is the newest seq no longer in history, and
    // streamLen is how much text each live stream has sent (the `at` offset)
    this.seq = 0;
    this.gen = 0;
    this.trimmedThrough = 0;
    this.streamLen = new Map();
    this.clients = new Set();     // SSE responses attached to this chat
    this.wsClients = new Set();   // WebSocket connections (primary transport)
    // messages the reader sent while a saved chat is still being opened: a
    // message echoed before the /resume clears the screen would vanish, so
    // they wait (in order) and go through the moment the chat is live
    this.held = [];
    // one line said in this chat once it is live (see retireIdleBridges)
    this.notice = '';
  }
  // a tab's stream belongs to exactly one bridge at a time; its close handler
  // asks the stream which, so a stream moved to another bridge is let go there
  attach(sock, kind) {
    (kind === 'ws' ? this.wsClients : this.clients).add(sock);
    sock.councilBridge = this;
  }
  detach(sock) {
    this.clients.delete(sock);
    this.wsClients.delete(sock);
    this.lastUsed = Date.now();
  }
  // every stream attached to `old` (a retired bridge) now follows this one
  adopt(old, ev) {
    const json = JSON.stringify(ev);
    for (const res of old.clients) { this.attach(res, 'sse'); res.write(`data: ${json}\n\n`); }
    for (const ws of old.wsClients) { this.attach(ws, 'ws'); ws.send(json); }
    old.clients.clear();
    old.wsClients.clear();
  }
  // a message from the reader: shown at once, then handed to the bots
  deliver(text, attachments) {
    if (this.opening()) { this.held.push({ text, attachments }); return; }
    // echo before send: the transcript shows the user's words immediately
    // (and after a reload — the bridge does not echo input back); echoed
    // attachments carry the display URL for inline thumbnails
    this.broadcast({
      type: 'user_echo', text, ts: new Date().toISOString(),
      attachments: attachments.map(a => ({ ...a, url: uploadUrl(a.path) })),
    });
    // the bridge gets exactly the Ink schema — {id, path, type} — no name
    // a turn to both bots: they take turns going first (the controller keeps count per chat)
    this.send({ type: 'input', text, first: 'alternate', attachments: attachments.map(({ id, path: p, type }) => ({ id, path: p, type })) });
  }
  subscriberCount() { return this.clients.size + this.wsClients.size; }
  setPhase(to) {
    if (!BRIDGE_PHASES.includes(to) || !BRIDGE_MOVES.has(this.phase + '>' + to)) return false;
    this.phase = to;
    if (this.live()) this.claimedSid = null;
    return true;
  }
  // the process is started and not closed: it can be written to
  get available() { return !!this.proc && this.phase !== 'closed'; }
  get closed() { return this.phase === 'closed'; }
  // the end, from any phase; false when it was already closed
  close() { return this.setPhase('closed'); }
  // the chat is open (answering or waiting)
  live() { return this.phase === 'idle' || this.phase === 'working'; }
  // a turn is in flight: never evicted or retired
  midTurn() { return this.phase === 'working' || this.phase === 'opening'; }
  // still bringing a saved chat up: a tab attaching now builds it offscreen
  opening() { return this.phase === 'opening' || this.phase === 'resuming'; }
  // the process's own start-up is over (its first 'ready' has come)
  startedUp() { return this.phase === 'resuming' || this.live(); }
  epoch() { return `${BOOT}.${this.id}.${this.gen}`; }
  // history is wiped (a resume or a new chat): every cursor into it is void
  wipeHistory() {
    this.history.length = 0;
    this.gen++;
    this.trimmedThrough = this.seq;
    this.streamLen.clear();
  }
  // a text delta says where in its stream it starts (`at`), so a page that is
  // re-sent a coalesced run it had partly seen puts the text in place rather
  // than adding it twice
  noteStream(ev) {
    const key = `${ev.model}|${ev.stream_id}|${ev.pane}`;
    if (ev.kind === 'text_delta') {
      const at = this.streamLen.get(key) || 0;
      this.streamLen.delete(key);
      this.streamLen.set(key, at + String(ev.text || '').length);
      while (this.streamLen.size > 500) this.streamLen.delete(this.streamLen.keys().next().value);
      ev.at = at;
    } else if (ev.kind === 'done') this.streamLen.delete(key);
  }
  pushHistory(ev) {
    const history = this.history;
    if (ev.type === 'stream' && ev.kind === 'text_delta') {
      const last = history[history.length - 1];
      if (last && last.type === 'stream' && last.kind === 'text_delta'
        && last.stream_id === ev.stream_id && last.model === ev.model && last.pane === ev.pane) {
        // the run keeps its first `at`, and takes the newest seq: a cursor
        // that saw only part of it is sent the whole run again
        last.text = String(last.text || '') + String(ev.text || '');
        last.seq = ev.seq;
        return;
      }
      // the record is its own object: the coalescing above must never
      // change an event that has already been sent
      ev = { ...ev };
    }
    history.push(ev);
    if (history.length > HISTORY_MAX) {
      const gone = history.splice(0, history.length - HISTORY_MAX);
      this.trimmedThrough = Math.max(this.trimmedThrough, gone[gone.length - 1].seq || 0);
    }
  }
  // the events a page holding history up to `after` has not seen
  historyAfter(after) { return this.history.filter(e => e.seq > after); }
  // can a page with this cursor be sent only what is new?
  canDelta(cursor) {
    return !!cursor && cursor.epoch === this.epoch()
      && cursor.after >= this.trimmedThrough && cursor.after <= this.seq;
  }
  broadcast(ev, record = true) {
    if (ev.type === 'status') {
      const { seq, ...rest } = ev;
      this.pinnedStatus = { ...(this.pinnedStatus || {}), ...rest };
    }
    if (record) {
      ev.seq = ++this.seq;
      if (ev.type === 'stream') this.noteStream(ev);
      this.pushHistory(ev);
    }
    const json = JSON.stringify(ev);
    const line = `data: ${json}\n\n`;
    for (const res of this.clients) res.write(line);
    for (const ws of this.wsClients) ws.send(json);
  }
  cmd() {
    if (process.env.COUNCIL_BRIDGE_CMD) return JSON.parse(process.env.COUNCIL_BRIDGE_CMD);
    const py = process.env.BOTFERENCE_PYTHON_BIN || 'python3';
    const sys = process.env.BOTFERENCE_COUNCIL_SYSTEM_FILE || this.tempFile('system.md', '');
    const task = process.env.BOTFERENCE_COUNCIL_TASK_FILE || this.tempFile('task.md', '');
    const args = [path.join(HOME, 'core', 'botference_ink_bridge.py'),
      '--system-prompt-file', sys, '--task-file', task];
    if (process.env.COUNCIL_CLAUDE_MODEL) args.push('--anthropic-model', process.env.COUNCIL_CLAUDE_MODEL);
    if (process.env.COUNCIL_CLAUDE_EFFORT) args.push('--claude-effort', process.env.COUNCIL_CLAUDE_EFFORT);
    if (process.env.COUNCIL_OPENAI_MODEL) args.push('--openai-model', process.env.COUNCIL_OPENAI_MODEL);
    if (process.env.COUNCIL_OPENAI_EFFORT) args.push('--openai-effort', process.env.COUNCIL_OPENAI_EFFORT);
    return [py, ...args];
  }
  tempFile(name, content) {
    const p = path.join(STATE, name);
    fs.writeFileSync(p, content);
    return p;
  }
  start() {
    const [cmd, ...args] = this.cmd();
    this.proc = spawn(cmd, args, {
      cwd: HOME,
      // API keys, per agent, decided fresh at every spawn (shared/keys.mjs):
      // a stored key is added, and every path that means "no key" DELETES the
      // variable rather than emptying it — including one this server inherited
      // from the shell or LaunchAgent that started it. The mode is the only
      // authority; nothing left over in our own environment gets a vote.
      env: profiles.withBotDirs(keys.applyEnv({
        ...process.env,
        BOTFERENCE_HOME: HOME,
        BOTFERENCE_PROJECT_ROOT: ROOT,
        BOTFERENCE_CLAUDE_TRANSPORT: 'programmatic', // the web frontend has no tmux to mirror
      }, COUNCIL_MODES)),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    // a write to a bot process that has just died fails with EPIPE, emitted
    // here; unheard, it would crash the whole server. The 'exit' handler
    // below reports the lost bridge.
    this.proc.stdin.on('error', err => {
      console.error(`[council] bridge ${this.id}: could not write to the bot process (${err.code || err.message})`);
    });
    let buf = '';
    this.proc.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        this.handle(ev);
      }
    });
    this.proc.stderr.on('data', d => this.broadcast({ type: 'bridge_log', text: String(d).slice(0, 500) }));
    this.proc.on('error', err => {
      this.disconnect({ code: -1, error: err.message });
    });
    this.proc.on('exit', code => {
      if (!this.available) return; // already handled (clean 'exit' event or error)
      this.disconnect({ code });
    });
    // EOF means we can no longer observe the runtime, even if the child has
    // not exited. Do not leave its last start event working forever.
    this.proc.stdout.on('end', () => {
      if (this.available) this.disconnect({ reason: 'bridge_stream_closed' });
    });
  }
  // the process is gone while messages still wait for the chat to open:
  // say so, and hand the words back so the reader can send them again
  dropHeld() {
    const texts = this.held.splice(0).map(m => m.text).filter(t => t.trim());
    if (!texts.length) return;
    this.broadcast({
      type: 'not_sent', texts,
      text: `Not sent: this chat could not be opened, so ${texts.length === 1 ? 'your message' : 'your messages'} `
        + 'did not reach the bots. The words are back in the message box.',
    });
  }
  disconnect(detail = {}) {
    this.close();
    this.dropHeld();
    this.broadcast({ type: 'bridge_exit', ...detail });
    despawnBridge(this);
  }
  handle(ev) {
    if (this.closed) return; // ignore buffered output from a retired process
    presence.handle(this.id, ev);
    if (ev.type === 'completion_context') {
      this.pinnedCtx = ev;
      this.broadcast(ev, false); // pinned + replayed on connect, never in history
      return;
    }
    if (ev.type === 'projects') {
      // learn which chat this bridge actually drives (the active session)
      let active = null;
      for (const pr of ev.projects || []) {
        for (const s of pr.sessions || []) if (s.active) { active = s.session_id; this.networkProject = pr.id || ''; }
      }
      for (const s of ev.inbox_sessions || []) if (s.active) { active = s.session_id; this.networkProject = ''; }
      if (active) {
        this.sid = active;
        if (active === this.claimedSid) this.claimedSid = null;
      }
      // workspace state: pinned globally + fanned out to every tab, never
      // recorded in this bridge's history (see publishProjects)
      publishProjects(ev, this);
      return;
    }
    if (ev.type === 'ready') {
      presence.closeBridge(this.id, 'interrupted', 'ready_without_terminal');
      // a spawn-time /resume is done at the ready that ENDS its turn — the
      // bridge's startup ready arrives first, and is itself held back
      if (this.phase === 'opening') { this.setPhase('resuming'); return; }
      if (this.phase === 'resuming') {
        this.setPhase('idle');
        // said before the ready, so a page building the chat offscreen has
        // it in place when the chat is swapped in (and a reload keeps it)
        if (this.notice) { this.broadcast({ type: 'room', speaker: 'system', text: this.notice }); this.notice = ''; }
        this.broadcast(ev);
        for (const m of this.held.splice(0)) this.deliver(m.text, m.attachments);
        return;
      }
      // a ready ends any turn; 'idle' already idle is no move at all
      if (this.phase !== 'idle') this.setPhase('idle');
    }
    // start-up lines of a process that is about to open a saved chat
    if (this.phase === 'opening' && ev.type !== 'exit') return;
    // default-deny/dismiss timers: an unanswered permission is denied and an
    // unanswered choice dismissed after 120s, so a walked-away browser can
    // never jam the turn queue (mirrors the review frontend's behavior)
    if (ev.type === 'permission_request') {
      clearTimeout(this.permTimer);
      const asked = ev.request_id;
      this.permTimer = setTimeout(() => {
        // names the question it answers, so it can never deny a later one
        this.send({ type: 'permission_response', allow: false, request_id: asked });
        this.broadcast({ type: 'permission_timeout' });
      }, 120000);
    }
    if (ev.type === 'permission_cleared') clearTimeout(this.permTimer);
    if (ev.type === 'choice_request') {
      clearTimeout(this.choiceTimer);
      const asked = ev.request_id;
      this.choiceTimer = setTimeout(() => {
        // names the question it dismisses, so it can never dismiss a later one
        const answer = { type: 'choice_response', index: null };
        if (asked) answer.request_id = asked;
        this.send(answer);
        this.broadcast({ type: 'choice_timeout' });
      }, 120000);
    }
    if (ev.type === 'choice_cleared') clearTimeout(this.choiceTimer);
    if (ev.type === 'clear_panes') {
      presence.closeBridge(this.id, 'interrupted', 'chat_reset');
      // a resume/new-chat wipes the transcript: drop stale history so a
      // reload doesn't replay the previous chat's events over the new one.
      // The new epoch rides the event, so a page that saw it keeps a cursor.
      this.wipeHistory();
      ev = { ...ev, epoch: this.epoch() };
    }
    if (ev.type === 'exit') {
      this.close();
      this.dropHeld();
      this.broadcast(ev);
      despawnBridge(this);
      // /quit closes THIS chat's bridge; the server stops with the last one
      if (bridges.size === 0) setTimeout(() => process.exit(0), 200);
      return;
    }
    if (ev.type === 'room' && this.networkProject && /^(claude|codex)/i.test(ev.speaker || '')) {
      try {
        const p = projectNetwork.parseProposal(ev.text);
        if (p) {
          projectNetwork.propose(ROOT, { a: this.networkProject, b: p.project, relation: p.relation, reason: p.reason });
          ev = { ...ev, text: ev.text.replace(p.line, '').trim() + '\n\nSuggested a project connection: ' + p.reason + ' (see Project connections).', blocks: [] };
        }
      } catch (e) { console.error('[project-network]', e.message); }
    }
    this.broadcast(ev);
  }
  send(obj) {
    if (!this.proc || !this.available) return false;
    if (obj?.type === 'input' && this.networkProject && obj.text && !/^\s*\//.test(obj.text)) {
      try {
        const ctx = projectNetwork.context(ROOT, { url: '', title: '', page_chat: [{ author: 'user', text: obj.text }] }, [this.networkProject], 4000);
        if (ctx) obj = { ...obj, text: obj.text + '\n\n' + ctx };
      } catch (e) { console.error('[project-network] context:', e.message); }
    }
    // a message starts a turn; the spawn-time /resume is sent while opening
    // (already counted as mid-turn) and a second message mid-turn is no move
    if (obj && obj.type === 'input' && (this.phase === 'starting' || this.phase === 'idle')) this.setPhase('working');
    this.lastUsed = Date.now();
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  }
}

// --- pool management ----------------------------------------------------
function spawnBridge(claimedSid = null) {
  const b = new Bridge(claimedSid);
  bridges.set(b.id, b);
  if (primaryId === null) primaryId = b.id;
  b.start();
  if (claimedSid) b.send({ type: 'input', text: `/resume ${claimedSid}` });
  return b;
}
function despawnBridge(b) {
  b.close();
  presence.closeBridge(b.id);
  clearTimeout(b.permTimer);
  clearTimeout(b.choiceTimer);
  bridges.delete(b.id);
  if (b.proc) { try { b.proc.kill(); } catch { } }
  if (primaryId === b.id) {
    const first = bridges.values().next();
    primaryId = first.done ? null : first.value.id;
  }
}
function ensurePrimary() {
  const cur = primaryId !== null ? bridges.get(primaryId) : null;
  if (cur) return cur;
  return spawnBridge();
}
function findBySid(sid) {
  for (const b of bridges.values()) {
    if (b.available && (b.sid === sid || b.claimedSid === sid)) return b;
  }
  return null;
}
// Mirror of paths.py work-dir resolution, just enough to answer "does a
// session file for this id exist?". When no sessions dir can be found at all
// the check stays permissive — the bridge itself is the authority then.
function sessionKnownMissing(sid) {
  if (!/^[\w-]+$/.test(sid)) return true;
  const candidates = [];
  if (process.env.BOTFERENCE_WORK_DIR) candidates.push(path.join(process.env.BOTFERENCE_WORK_DIR, 'sessions'));
  candidates.push(
    path.join(ROOT, 'botference', 'sessions'),
    path.join(ROOT, 'work', 'sessions'),
    path.join(ROOT, 'sessions'),
  );
  const dirs = candidates.filter(d => { try { return fs.statSync(d).isDirectory(); } catch { return false; } });
  if (!dirs.length) return false;
  return !dirs.some(d => fs.existsSync(path.join(d, `${sid}.json`)));
}
// Evict the least-recently-used bridge that is idle and has no attached
// tabs. Never evicts a bridge mid-turn or one someone is looking at.
function reapIdleBridge() {
  let victim = null;
  for (const b of bridges.values()) {
    if (b.midTurn() || presence.hasBridge(b.id) || b.subscriberCount() > 0) continue;
    if (!victim || b.lastUsed < victim.lastUsed) victim = b;
  }
  if (victim) despawnBridge(victim);
  return !!victim;
}
// Resolve the bridge a connection with ?chat=<sid> should attach to,
// spawning one when that chat has no live bridge yet. On refusal (unknown
// chat) the connection falls back to the primary bridge and the client is
// told why via a route_error event. There is no open-chat limit.
function attachTarget(sid) {
  if (!sid) return { bridge: ensurePrimary() };
  const live = findBySid(sid);
  if (live) return { bridge: live };
  if (sessionKnownMissing(sid)) return { bridge: ensurePrimary(), error: 'chat not found' };
  if (bridges.size >= PARK_BRIDGES_AT) reapIdleBridge();
  return { bridge: spawnBridge(sid) };
}
// Resolve which bridge a POST addresses: explicit bridge id first (what the
// client learned from its hello), then a chat sid, then the primary. A POST
// naming a bridge that no longer exists is REFUSED, never rerouted — landing
// a message in a different chat than the tab shows is the failure mode this
// whole pool exists to prevent.
function bridgeForPost(data) {
  if (data && typeof data.bridge === 'string' && data.bridge) {
    return bridges.get(data.bridge) || null;
  }
  if (data && typeof data.chat === 'string') { const b = findBySid(data.chat); if (b) return b; }
  return primaryId !== null ? bridges.get(primaryId) : null;
}

// --- HTTP ---------------------------------------------------------------
// SSE through proxies/CDN edges (cloudflared included): flush headers at
// once, disable Nagle, and pad the first chunk past typical edge buffering
// thresholds with an SSE comment (EventSource ignores comment lines) —
// otherwise the edge holds the response and the browser sees zero events.
const SSE_PAD = ':' + ' '.repeat(2048) + '\n\n';
function sseOpen(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-store',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  if (typeof res.flushHeaders === 'function') res.flushHeaders();
  if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true);
  res.write(SSE_PAD);
}
const MIME = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.heic': 'image/heic', '.pdf': 'application/pdf',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.pdf': 'application/pdf', '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.json': 'application/json', '.csv': 'text/csv',
  '.markdown': 'text/plain; charset=utf-8',
};
function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, {
      'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store',
    }).end(buf);
  });
}
function readBody(req, res, cap, fn) {
  let body = '';
  req.on('data', c => { body += c; if (body.length > cap) req.destroy(); });
  req.on('end', () => {
    try { fn(JSON.parse(body || '{}')); }
    catch { res.writeHead(400, JSON_HEAD).end('{"ok":false}'); }
  });
}

// --- file uploads (images + PDFs) ---------------------------------------
// Content decides, not the filename: sniff magic bytes and derive the
// extension from what the file actually is.
function sniffImage(buf) {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  // xlsx/docx are zips telling their kind by their entry paths (xl/ vs
  // word/); a legacy Office file is an OLE2 compound document whose stream
  // directory names the app — "WordDocument" (UTF-16LE) marks a .doc, and
  // anything else OLE2 keeps the old answer, xls.
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    if (buf.includes('xl/')) return 'xlsx';
    if (buf.includes('word/')) return 'docx';
  }
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0xd0cf11e0 && buf.readUInt32BE(4) === 0xa1b11ae1) {
    return buf.includes(Buffer.from('WordDocument', 'utf16le')) ? 'doc' : 'xls';
  }
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 6 && (buf.subarray(0, 6).toString('latin1') === 'GIF87a' || buf.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'gif';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('latin1') === 'ftyp'
    && /^(heic|heix|hevc|mif1|msf1)/.test(buf.subarray(8, 12).toString('latin1'))) return 'heic';
  return null;
}
// Text files have no magic bytes, so content alone cannot tell a .md from a
// .txt — the browser's declared type and filename (x-filename) name the kind,
// and the bytes only have to be honest UTF-8 text with no NUL in them.
const TEXT_EXT = /\.(md|markdown|txt|csv|json)$/i;
const TEXT_MIME = /^(text\/(markdown|plain|csv|x-markdown)|application\/json)\b/i;
function sniffText(buf, contentType, filename) {
  const byName = (TEXT_EXT.exec(String(filename || '')) || [])[1];
  const byType = TEXT_MIME.test(String(contentType || ''));
  if (!byName && !byType) return null;
  if (buf.includes(0)) return null;
  try { new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return null; }
  const ext = (byName || '').toLowerCase();
  if (ext === 'markdown') return 'md';
  if (ext) return ext;
  const ct = String(contentType || '').toLowerCase();
  return /markdown/.test(ct) ? 'md' : /csv/.test(ct) ? 'csv' : /json/.test(ct) ? 'json' : 'txt';
}
const FILE_EXT = /\.(pdf|xlsx?|docx?|md|txt|csv|json)$/i;
const uploadUrl = abs => '/uploads/' + path.relative(UPLOADS, abs).split(path.sep).map(encodeURIComponent).join('/');
function uploadEndpoint(req, res) {
  const chunks = [];
  let size = 0;
  req.on('data', c => {
    size += c.length;
    // over the cap: stop retaining (memory stays bounded), answer 413 at end
    if (size <= UPLOAD_MAX) chunks.push(c);
  });
  req.on('end', () => {
    if (size > UPLOAD_MAX) {
      res.writeHead(413, JSON_HEAD).end(JSON.stringify({ ok: false, error: 'file too large (10MB max)' }));
      return;
    }
    const buf = Buffer.concat(chunks);
    const ext = sniffImage(buf) || sniffText(buf, req.headers['content-type'], req.headers['x-filename']);
    if (!ext) {
      res.writeHead(400, JSON_HEAD).end(JSON.stringify({ ok: false, error: 'not an image, PDF, spreadsheet, Word or text file (png/jpeg/gif/webp/heic · pdf · xlsx/xls · docx/doc · md/txt/csv/json)' }));
      return;
    }
    const month = new Date().toISOString().slice(0, 7); // yyyy-mm
    const dir = path.join(UPLOADS, month);
    const id = crypto.randomBytes(8).toString('hex');
    const abs = path.join(dir, `${id}.${ext}`);
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(abs, buf, { mode: 0o600 });
    } catch {
      res.writeHead(500, JSON_HEAD).end(JSON.stringify({ ok: false, error: 'could not store upload' }));
      return;
    }
    res.writeHead(200, JSON_HEAD).end(JSON.stringify({
      ok: true,
      attachment: { id, path: abs, type: FILE_EXT.test('.' + ext) ? 'file' : 'image', url: uploadUrl(abs) },
    }));
  });
}
// /input attachments must point at files THIS server stored — never an
// arbitrary path the browser names. Returns the bridge-schema list
// ({id, path, type:'image'|'file'} — exactly what the Ink TUI sends) or
// null. The type is re-derived from the stored file, never trusted.
function cleanAttachments(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > UPLOAD_MAX_PER_MSG) return null;
  const out = [];
  for (const a of raw) {
    const p = path.resolve(String((a && a.path) || ''));
    const rel = path.relative(UPLOADS, p);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !fs.existsSync(p)) return null;
    const type = FILE_EXT.test(p) ? 'file' : 'image';
    out.push({ id: String((a && a.id) || path.basename(p)), path: p, type });
    // the reader's own filename, for the echo only (see /input) — never a
    // path, never long, never part of what the bridge receives
    const name = String((a && a.name) || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').slice(0, 120);
    if (name) out[out.length - 1].name = name;
  }
  return out;
}

// ?after=<seq>&epoch=<epoch>: what the page already holds of this chat
const cursorOf = reqUrl => {
  const q = new URLSearchParams(String(reqUrl || '').split('?')[1] || '');
  const after = Number(q.get('after'));
  const epoch = String(q.get('epoch') || '');
  if (!Number.isInteger(after) || after < 0 || !/^[\w.-]{1,80}$/.test(epoch)) return null;
  return { after, epoch };
};
const chatParamOf = reqUrl => {
  const q = String(reqUrl || '').split('?')[1] || '';
  const m = /(?:^|&)chat=([^&]*)/.exec(q);
  return m ? decodeURIComponent(m[1]) : '';
};
// shared connect sequence for /events and /ws: route_error (if the requested
// chat could not be attached), hello, pinned context, history, replay_done.
// A page that names a cursor this bridge can honour is sent only the events
// after it (the hello says which: replay 'delta' or 'full').
function replayTo(send, b, routeError, cursor = null) {
  if (routeError) send({ type: 'route_error', error: routeError });
  const delta = !routeError && b.canDelta(cursor);
  send(helloEvent(b, delta ? 'delta' : 'full'));
  if (b.pinnedCtx) send(b.pinnedCtx);
  if (b.pinnedStatus) send(b.pinnedStatus);
  // freshest workspace sidebar regardless of which bridge computed it —
  // per-bridge history no longer carries projects events
  if (latestProjects) send(remarkProjects(latestProjects, b, b.id === latestProjectsFrom));
  const events = delta ? b.historyAfter(cursor.after) : b.history;
  for (const ev of events) send(ev);
  // explicit replay boundary: the client pins the transcript to the bottom
  // here instead of trusting per-event scroll heuristics during replay
  send({ type: 'replay_done', count: events.length, replay: delta ? 'delta' : 'full', head: b.seq, epoch: b.epoch() });
}
const agentName = a => (String(a) === 'codex' ? 'Codex' : 'Claude');
const anyBridgeAvailable = () => {
  for (const b of bridges.values()) if (b.available) return true;
  return false;
};
// A billing change only reaches a NEWLY spawned bridge — so retire every idle
// one the moment the user flips a switch or changes a key. Their chats lose
// nothing: the next turn respawns with /resume from the session file, now
// under the new billing. Only a bridge that is mid-turn keeps its old env,
// and only until that turn ends — there is no honest way around that short
// of killing a live turn, which this server will not do to answer a settings
// click. So the answer is 'now' unless such a bridge is left running
// ('next-bridge'), and the UI says so in those words.
//
// Never silently: a retired chat someone is looking at is opened again at
// once under the new billing, its tabs follow it, and the chat says in one
// line which bots were stopped, why, and that they start on the next message.
function retireIdleBridges(why) {
  let kept = false;
  for (const b of [...bridges.values()]) {
    if (b.midTurn() || presence.hasBridge(b.id)) { kept = true; continue; }
    const watched = b.subscriberCount() > 0;
    const sid = b.sid || b.claimedSid;
    despawnBridge(b);
    if (!watched) continue;
    // a chat never saved (nothing said in it yet) has nothing to reopen
    const nb = spawnBridge(sid && !sessionKnownMissing(sid) ? sid : null);
    const text = `${why}, so Claude and Codex were stopped in this chat for the change to take effect. `
      + 'They start again with your next message.';
    if (nb.opening()) nb.notice = text;
    nb.adopt(b, { type: 'bots_stopped', text, bridge_id: nb.id, resuming: nb.opening(), epoch: nb.epoch() });
    if (!nb.opening()) nb.broadcast({ type: 'room', speaker: 'system', text });
    // messages waiting for the retired process to open the chat wait for this one
    for (const m of b.held.splice(0)) nb.deliver(m.text, m.attachments);
  }
  return kept ? 'next-bridge' : 'now';
}

// --- the left panel's own path -------------------------------------------
// Rename, move, archive or delete from a row in the page's list of chats.
// These are not messages: they must not add a line to the chat that is open
// and must not wait behind a bot turn. So they do not go in as typed
// commands. The page posts one request to /panel, one bot process does it
// (Botference.panel_action) and answers with a 'panel_result' line, and that
// answer is the reply to the POST. Nothing is said in any chat.
const PANEL_ACTIONS = new Set([
  'rename', 'move', 'archive', 'unarchive', 'delete',
  'new-project', 'project-archive', 'project-unarchive', 'project-delete',
]);
const PANEL_WAIT_MS = Number(process.env.COUNCIL_PANEL_WAIT_MS) || 10000;
let nextPanelSeq = 1;
// Which process does it. A chat that is open in a process can only be changed
// safely by that process (it holds the chat in memory and would write its own
// copy back). Any other chat is a file on disk, and a project is a folder:
// the asking tab's own process does those, or any process that can listen.
function panelBridge(data) {
  // a process still opening a saved chat throws away what it says (see
  // Bridge.handle), so it could not answer
  const usable = b => !!b && b.available && b.phase !== 'opening';
  if (data.sid) {
    const owner = findBySid(data.sid);
    if (owner) return usable(owner) ? { bridge: owner } : { error: 'That chat is still opening. Try again in a moment.' };
  }
  const own = bridgeForPost(data);
  if (usable(own)) return { bridge: own };
  for (const b of bridges.values()) if (usable(b)) return { bridge: b };
  return { error: 'The council is still starting. Try again in a moment.' };
}
// One request to one process; resolves with its answer. The answer is read
// off the process's own stream by a listener attached for just that long.
function askBridge(bridge, request) {
  return new Promise(resolve => {
    const id = 'p' + nextPanelSeq++;
    let timer = null;
    const listener = {
      send(json) {
        if (!json.includes('"panel_result"')) return;
        let ev; try { ev = JSON.parse(json); } catch { return; }
        if (ev.type === 'panel_result' && ev.id === id) done(ev);
      },
    };
    const done = ev => {
      clearTimeout(timer);
      (listener.councilBridge || bridge).detach(listener);
      // the answer to one request is not part of the chat: a reload must not
      // be sent it again
      const at = bridge.history.findLastIndex(e => e.type === 'panel_result' && e.id === id);
      if (at >= 0) bridge.history.splice(at, 1);
      resolve(ev);
    };
    bridge.attach(listener, 'ws');
    timer = setTimeout(() => done({ ok: false, error: 'No answer from the council. Try again.' }), PANEL_WAIT_MS);
    if (!bridge.send({ type: 'panel', id, ...request })) done({ ok: false, error: 'The council is not running.' });
  });
}
async function panelRequest(data) {
  try {
    const action = typeof data.action === 'string' ? data.action : '';
    if (!PANEL_ACTIONS.has(action)) return { ok: false, error: 'The panel cannot do that.' };
    const request = { action };
    for (const [key, cap] of [['sid', 200], ['title', 300], ['project', 200]]) {
      if (typeof data[key] === 'string') request[key] = data[key].slice(0, cap);
    }
    const pick = panelBridge({ ...data, sid: request.sid || '' });
    if (pick.error) return { ok: false, error: pick.error };
    if (action === 'project-delete') {
      // every chat in the project goes with it. A chat of it that is open in
      // a bot process would be written straight back by that process, so each
      // such process lets go of its chat first; none may be mid-answer.
      const inside = [...bridges.values()].filter(b => b.available && b.networkProject === request.project);
      if (inside.some(b => b.midTurn())) {
        return { ok: false, error: 'The bots are still working in a chat in this project. Try again when they finish.' };
      }
      for (const b of inside) {
        if (b !== pick.bridge && b.sid) await askBridge(b, { action: 'delete', sid: b.sid });
      }
    }
    const answer = await askBridge(pick.bridge, request);
    const out = { ok: !!answer.ok };
    if (!out.ok) out.error = String(answer.error || 'That did not work.');
    if (answer.project) out.project = String(answer.project);
    if (answer.fresh) out.fresh = true;
    return out;
  } catch (e) {
    console.error('[council] panel:', e.message);
    return { ok: false, error: 'That did not work.' };
  }
}

// --- web-page chats in the left panel --------------------------------------
// The browser plugin's chats about a web page live in the plugin's own
// records, not the council's (see page-chats.mjs). The panel lists them (name,
// address, date) and can copy one into the council as a chat of its own.
const pluginRoot = () => pageChats.pluginWorkspace({ fallback: HOME });
function pageChatList() {
  try {
    const ws = pluginRoot();
    return { ok: true, ...pageChats.listPageChats(ws), base: pageChats.discussBase([ws, HOME]) };
  } catch (e) {
    console.error('[council] page chats:', e.message);
    return { ok: false, pages: [], total: 0 };
  }
}
async function pageChatCopy(data) {
  try {
    const r = await pageChats.copyPageChat({
      workspace: pluginRoot(), id: String(data.id || ''), councilRoot: ROOT, home: HOME,
    });
    if (r.ok) {
      // the copy is a new file on disk: one bot process re-reads the folder
      // and the fresh list goes to every tab
      const pick = panelBridge({ bridge: data.bridge });
      if (pick.bridge) await askBridge(pick.bridge, { action: 'refresh' });
    }
    return r;
  } catch (e) {
    console.error('[council] copy a page chat:', e.message);
    return { ok: false, error: 'Could not copy that chat. Try again.' };
  }
}

// --- served paths and the Artifacts section --------------------------------
// ONE rule for "may this path be handed out": the /files/ route and the
// artifact check both go through servedPath, so the check can never say yes
// to a path the route would refuse. A dot-segment (.botference secrets, .git,
// hidden files) or an escape from the workspace root is not served.
function servedPath(raw) {
  const file = path.resolve(ROOT, raw);
  const rel = path.relative(ROOT, file);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) ||
      rel.split(path.sep).some(seg => seg.startsWith('.'))) return null;
  return { file, rel: rel.split(path.sep).join('/') };
}
// What a declared path is on disk: present (a file /files/ would serve),
// missing (served root, but nothing there), unserved (outside what /files/
// serves). `rel` is the path the route takes, so one file spelled two ways
// (absolute, ./relative) is recognised as one.
const ARTIFACT_CHECK_MAX = 500;
function artifactFileState(declared) {
  const served = servedPath(declared.replace(/^\/files\//, ''));
  if (!served) return { file: 'unserved', rel: '' };
  let isFile = false;
  try { isFile = fs.statSync(served.file).isFile(); } catch { }
  return { file: isFile ? 'present' : 'missing', rel: served.rel };
}
// Reviews live beside the chat's other state, one small file per chat, so they
// hold on every device that opens it. Only REVIEWED files are written: a path
// absent from the file is unreviewed. The same file holds the owner's LEVEL
// for a file (`levels`: path -> primary | supporting | working); a path with
// no entry has the declarer's word or the page's guess. A new declaration
// never touches a level. `n` is how many times the chat had
// declared that file when it was reviewed; the page compares it with the
// count now, so a file declared again is unreviewed again.
const ARTIFACT_CHAT_RE = /^[\w-]{1,128}$/;
const ARTIFACT_REVIEW_STATES = ['unreviewed', 'reviewed'];
const ARTIFACT_REVIEW_MAX = 2000;
const artifactReviewFile = chat => path.join(STATE, 'artifact-reviews', `${chat}.json`);
function readArtifactRecord(chat) {
  try {
    const d = JSON.parse(fs.readFileSync(artifactReviewFile(chat), 'utf8'));
    const obj = v => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    return { reviewed: obj(d.reviewed), levels: obj(d.levels) };
  } catch { return { reviewed: {}, levels: {} }; }
}
function writeArtifactRecord(chat, rec) {
  const file = artifactReviewFile(chat);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ reviewed: rec.reviewed, levels: rec.levels }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
// THE ONE FUNCTION that changes a review. A file is `unreviewed` or `reviewed`
// (ARTIFACT_REVIEW_STATES); the record holds exactly the reviewed ones.
// Refused: a state that is not on the list, a move to the state it is already
// in, a review without a declaration count, a review of a file that cannot be
// opened, and a record past its size cap.
function moveArtifactReview(reviewed, declared, to, n) {
  if (!ARTIFACT_REVIEW_STATES.includes(to)) return { ok: false, error: `unknown state ${JSON.stringify(to)}` };
  if (!declared || declared.length > 1024) return { ok: false, error: 'no such file' };
  const from = Object.prototype.hasOwnProperty.call(reviewed, declared) ? 'reviewed' : 'unreviewed';
  if (to === 'reviewed') {
    if (!Number.isInteger(n) || n < 1) return { ok: false, error: 'a review names how many times the file was declared' };
    if (artifactFileState(declared).file !== 'present') return { ok: false, error: 'only a file that can be opened is reviewed' };
    if (from === 'reviewed' && reviewed[declared] === n) return { ok: false, error: 'already reviewed' };
    if (from === 'unreviewed' && Object.keys(reviewed).length >= ARTIFACT_REVIEW_MAX) return { ok: false, error: 'too many reviews in this chat' };
    reviewed[declared] = n;
  } else {
    if (from === 'unreviewed') return { ok: false, error: 'already unreviewed' };
    delete reviewed[declared];
  }
  return { ok: true, state: to };
}
// THE ONE FUNCTION that changes an owner's level. A level is one of
// ARTIFACT_LEVELS, or 'auto' (hand the file back to the declarer and the
// guess, which removes the entry). Refused: a name not on the list, a move to
// the level already chosen, 'auto' with nothing chosen, and a record past its cap.
const ARTIFACT_LEVELS = ['primary', 'supporting', 'working'];
function moveArtifactLevel(levels, declared, to) {
  if (to !== 'auto' && !ARTIFACT_LEVELS.includes(to)) return { ok: false, error: `unknown level ${JSON.stringify(to)}` };
  if (!declared || declared.length > 1024) return { ok: false, error: 'no such file' };
  const has = Object.prototype.hasOwnProperty.call(levels, declared);
  if (to === 'auto') {
    if (!has) return { ok: false, error: 'already automatic' };
    delete levels[declared];
  } else {
    if (has && levels[declared] === to) return { ok: false, error: 'already at that level' };
    if (!has && Object.keys(levels).length >= ARTIFACT_REVIEW_MAX) return { ok: false, error: 'too many levels in this chat' };
    levels[declared] = to;
  }
  return { ok: true, level: to };
}

export function handler(req, res) {
  const url = req.url.split('?')[0];
  if (req.method === 'POST' && rateLimited(req)) {
    res.writeHead(429, JSON_HEAD).end('{"ok":false,"error":"rate limited — slow down"}');
    return;
  }
  if (AUTH.mode() !== 'open' && req.method === 'POST' && url === '/auth' && (AUTH.mode() === 'password' || isLocalDirect(req))) { authEndpoint(req, res); return; }
  if (!authorized(req)) { denied(req, res); return; }

  if (req.method === 'GET' && url === '/presence') {
    res.writeHead(200, JSON_HEAD).end(JSON.stringify(presence.snapshot()));
    return;
  }
  if (req.method === 'GET' && (url === '/project-network/view' || /^\/network-assets\/network\.(js|css)$/.test(url))) {
    const name = url === '/project-network/view' ? 'network.html' : path.basename(url);
    serveFile(res, path.join(COUNCIL, '../shared/network-ui', name));
    return;
  }
  if (req.method === 'GET' && url === '/project-network') {
    try {
      const q = new URLSearchParams(req.url.split('?')[1] || '');
      if (q.get('root') && path.resolve(q.get('root')) !== path.resolve(ROOT)) throw new Error('This council serves one workspace');
      const cfg = (() => { try { return JSON.parse(fs.readFileSync(path.join(HOME, '.botference/plugin/config.json'), 'utf8')); } catch { return {}; } })();
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, ...projectNetwork.view(ROOT, { refresh: q.get('refresh') === '1' }),
        roots: [ROOT], surface: 'council', discuss_base: cfg.discuss_web || 'http://127.0.0.1:4189' }));
    } catch (e) { res.writeHead(400, JSON_HEAD).end(JSON.stringify({ ok: false, error: e.message })); }
    return;
  }
  if (req.method === 'POST' && url === '/project-network/edge') {
    readBody(req, res, 10000, data => {
      try {
        if (data.root && path.resolve(data.root) !== path.resolve(ROOT)) throw new Error('This council serves one workspace');
        projectNetwork.changeLink(ROOT, String(data.id || ''), String(data.action || ''));
        res.writeHead(200, JSON_HEAD).end('{"ok":true}');
      } catch (e) { res.writeHead(400, JSON_HEAD).end(JSON.stringify({ ok: false, error: e.message })); }
    }); return;
  }
  if (req.method === 'POST' && url === '/project-network/output') {
    readBody(req, res, 10000, data => {
      try {
        if (data.root && path.resolve(data.root) !== path.resolve(ROOT)) throw new Error('This council serves one workspace');
        const file = fs.realpathSync(path.resolve(ROOT, String(data.file || '')));
        const old = projectNetwork.records(ROOT).outputs.find(o => o.path === file);
        const allowedRoot = old?.allowed_root || path.join(ROOT, 'projects');
        projectNetwork.syncProjects(ROOT);
        const result = projectNetwork.registerOutput(ROOT, { file, allowedRoot, project: String(data.project || ''), title: String(data.title || '') });
        res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, output: result.output }));
      } catch (e) { res.writeHead(400, JSON_HEAD).end(JSON.stringify({ ok: false, error: e.message })); }
    }); return;
  }

  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    serveFile(res, path.join(ASSETS, 'index.html'));
    return;
  }
  if (req.method === 'GET' && url.startsWith('/assets/')) {
    const file = path.resolve(ASSETS, decodeURIComponent(url.slice('/assets/'.length)));
    const rel = path.relative(ASSETS, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403).end(); return; }
    serveFile(res, file);
    return;
  }
  if (req.method === 'GET' && url === '/events') {
    if (presenceOnly(req)) {
      sseOpen(res);
      res.write(`data: ${JSON.stringify(presence.snapshot())}\n\n`);
      presenceSse.add(res);
      req.on('close', () => presenceSse.delete(res));
      return;
    }
    const { bridge: b, error } = attachTarget(chatParamOf(req.url));
    sseOpen(res);
    replayTo(ev => res.write(`data: ${JSON.stringify(ev)}\n\n`), b, error, cursorOf(req.url));
    b.attach(res, 'sse');
    req.on('close', () => res.councilBridge.detach(res));
    return;
  }
  if (req.method === 'POST' && url === '/upload') {
    if (!anyBridgeAvailable()) { res.writeHead(409, JSON_HEAD).end('{"ok":false,"error":"bridge is not running"}'); return; }
    uploadEndpoint(req, res);
    return;
  }
  // Project deliverables: bots save rendered artifacts (plots, reports,
  // HTML pages) into the workspace and link them in chat as /files/<relpath>.
  // Auth-gated like everything else; any dot-segment (.botference secrets,
  // .git, hidden files) is refused so only real content is reachable.
  if (req.method === 'GET' && url.startsWith('/files/')) {
    const served = servedPath(decodeURIComponent(url.slice('/files/'.length)));
    if (!served) { res.writeHead(403).end(); return; }
    serveFile(res, served.file);
    return;
  }
  // The Artifacts section of the side panel: which of the files a chat has
  // declared can actually be opened, and which of them the owner has reviewed.
  // The list itself is derived in the page from the transcript; the server
  // only answers about the disk and keeps the reviews with the chat.
  if (req.method === 'POST' && url === '/artifacts/check') {
    readBody(req, res, 200000, data => {
      const asked = Array.isArray(data.paths) ? data.paths.slice(0, ARTIFACT_CHECK_MAX) : [];
      const files = {};
      for (const p of asked) if (typeof p === 'string' && p.length <= 1024) files[p] = artifactFileState(p);
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, files }));
    }); return;
  }
  if (req.method === 'GET' && url === '/artifact-reviews') {
    const chat = String(new URL(req.url, 'http://x').searchParams.get('chat') || '');
    if (!ARTIFACT_CHAT_RE.test(chat)) { res.writeHead(400, JSON_HEAD).end('{"ok":false}'); return; }
    res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, ...readArtifactRecord(chat) }));
    return;
  }
  if (req.method === 'POST' && url === '/artifact-reviews') {
    readBody(req, res, 10000, data => {
      const chat = String(data.chat || '');
      if (!ARTIFACT_CHAT_RE.test(chat)) { res.writeHead(400, JSON_HEAD).end('{"ok":false}'); return; }
      const rec = readArtifactRecord(chat);
      // one route for both choices: a body with `level` moves the level, one
      // with `state` moves the review
      const r = data.level !== undefined
        ? moveArtifactLevel(rec.levels, String(data.path || ''), String(data.level))
        : moveArtifactReview(rec.reviewed, String(data.path || ''), String(data.state || ''), data.n);
      if (r.ok) {
        try { writeArtifactRecord(chat, rec); }
        catch (e) { res.writeHead(500, JSON_HEAD).end(JSON.stringify({ ok: false, error: 'could not save', ...readArtifactRecord(chat) })); return; }
      }
      // a refusal still carries the record as it stands, so a second device
      // that raced the first one simply catches up
      res.writeHead(r.ok ? 200 : 409, JSON_HEAD).end(JSON.stringify({ ...r, ...rec }));
    }); return;
  }
  // What is actually IN a project: its folder, read-only, shallow.
  //
  // Deliberately NOT part of the projects snapshot. That snapshot is
  // recomputed after every turn and broadcast to every attached tab, so
  // everything in it is paid for by every turn of every chat; a directory
  // listing nobody has asked to see is exactly the wrong thing to put there.
  // This is a request, made when a reader opens the contents panel.
  //
  // Same refusals as /files/: a dot-segment or an escape is 403, so the
  // listing can never name .botference, .git, or anything outside the
  // project folder it was asked about.
  if (req.method === 'GET' && url === '/project-contents') {
    // `url` is the path alone (the query was split off at the top of handler)
    const id = String(new URL(req.url, 'http://x').searchParams.get('id') || '');
    if (!id || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id) || id.includes('..')) {
      res.writeHead(400).end(); return;
    }
    const dir = path.resolve(ROOT, 'projects', id);
    const rel = path.relative(path.join(ROOT, 'projects'), dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403).end(); return; }
    res.writeHead(200, JSON_HEAD)
      .end(JSON.stringify({ ok: true, id, files: projectContents(dir) }));
    return;
  }
  if (req.method === 'GET' && url.startsWith('/uploads/')) {
    const file = path.resolve(UPLOADS, decodeURIComponent(url.slice('/uploads/'.length)));
    const rel = path.relative(UPLOADS, file);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) { res.writeHead(403).end(); return; }
    serveFile(res, file);
    return;
  }
  if (req.method === 'POST' && url === '/input') {
    readBody(req, res, 64000, data => {
      const text = String(data.text || '');
      const attachments = cleanAttachments(data.attachments);
      if (attachments === null) { res.writeHead(400, JSON_HEAD).end('{"ok":false,"error":"bad attachments"}'); return; }
      if (!text.trim() && !attachments.length) { res.writeHead(200, JSON_HEAD).end('{"ok":false,"error":"empty"}'); return; }
      if (text.length > 16000) { res.writeHead(200, JSON_HEAD).end('{"ok":false,"error":"too long"}'); return; }
      // /profile [name]: which accounts and history the bots run under. Handled
      // here, not by the bots: a switch restarts this server under the new one.
      const pm = /^\/profile(?:\s+(\S+))?\s*$/.exec(text.trim());
      if (pm) {
        const say = msg => {
          const b = bridgeForPost(data);
          if (b) b.broadcast({ type: 'room', speaker: 'system', text: msg });
          res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, profile: msg }));
        };
        let list;
        try { list = profiles.listProfiles(); } catch (e) { say(`profiles: ${e.message || e}`); return; }
        if (!list.length) { say('No profiles are set up on this machine. `botference profile init <name>` adopts the current accounts and history as the first one.'); return; }
        if (!pm[1]) {
          say(`Profile: ${PROFILE ? PROFILE.name : '(none)'}. Available: ${list.map(p => p.name).join(', ')}. Switch with /profile <name>.`);
          return;
        }
        let r;
        try { r = profiles.setActive(pm[1]); } catch (e) { say(`profiles: ${e.message || e}`); return; }
        if (!r.ok) { say(r.error); return; }
        if (!r.changed) { say(`Already on profile ${r.name}.`); return; }
        const me = profiles.ownLabel();
        const restarted = profiles.restartServices({ except: me });
        const self = profiles.SERVICE_LABELS.includes(me);
        say(`Switched to profile ${r.name}. ${self ? 'The council restarts now; reload this page in a few seconds.' : 'Restart the council to apply it.'}${restarted.length ? ` Also restarted: ${restarted.join(', ')}.` : ''}`);
        if (self) setTimeout(() => process.exit(75), 500);
        return;
      }
      const bridge = bridgeForPost(data);
      if (!bridge || !bridge.available) { res.writeHead(409, JSON_HEAD).end('{"ok":false,"error":"bridge is not running"}'); return; }
      // a typed /resume targeting a chat another bridge already drives must
      // not fork the session into two processes — tell the tab to reattach
      // to the live bridge instead
      const rm = /^\/resume\s+([\w-]+)\s*$/.exec(text.trim());
      if (rm) {
        const owner = findBySid(rm[1]);
        if (owner && owner !== bridge) {
          res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, switch: rm[1] }));
          return;
        }
      }
      bridge.deliver(text, attachments);
      res.writeHead(200, JSON_HEAD).end('{"ok":true}');
    });
    return;
  }
  if (req.method === 'POST' && url === '/interrupt') {
    readBody(req, res, 1000, data => {
      const bridge = bridgeForPost(data);
      const ok = bridge && bridge.send({ type: 'interrupt' });
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: !!ok }));
    });
    return;
  }
  // the mic button: a recorded clip in, its words out (frontends/shared/transcribe.mjs)
  // Browser requests stay under the parent Council Access application. The
  // original /transcribe remains the service-token endpoint for Shortcuts.
  const transcriptionPath = url === '/transcribe' || url === '/dictation/transcribe';
  if (req.method === 'POST' && transcriptionPath) {
    readBody(req, res, 16 * 1024 * 1024, async data => {
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) abort.abort(); });
      // absent engine = whisper (old shortcuts); an unknown one is a 400
      const picked = resolveEngine(data);
      let r;
      if (picked.error) r = { status: 400, body: { ok: false, error: picked.error } };
      else if (picked.engine === 'claude-code') r = await claudeTranscribeRequest(data, {signal:abort.signal});
      else if (picked.engine === 'cohere') r = await cohereTranscribeRequest(data);
      else r = await transcribeRequest(data);
      r = await formatDictation(data, r, {signal:abort.signal});
      noteTranscriptionUpload(picked.engine, r, data);
      if (res.destroyed) return;
      res.writeHead(r.status, JSON_HEAD).end(JSON.stringify(r.body));
    });
    return;
  }
  if (req.method === 'GET' && transcriptionPath) {
    res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, ...whisperStatus(), claude:claudeDictationStatus(), cohere:{ ...cohereStatus(), live: liveStatus().mode }, last_upload:transcriptionUploadStatus() }));
    return;
  }
  // reading notes: which bot should answer them? A small model reads the
  // reader's covering message (frontends/shared/note-route.mjs). `to` is null
  // when no model could answer; the page then sends the notes untagged.
  if (req.method === 'POST' && url === '/notes/route') {
    readBody(req, res, 8000, async data => {
      const abort = new AbortController();
      res.on('close', () => { if (!res.writableEnded) abort.abort(); });
      const r = await routeNote(data.text, { signal: abort.signal });
      if (res.destroyed) return;
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: true, ...r }));
    });
    return;
  }
  // a checklist tick: the item's text and its new state, to the bridge, which
  // flips it in the shared transcript so the bots see where the reader is
  if (req.method === 'POST' && url === '/tick') {
    readBody(req, res, 4000, data => {
      const bridge = bridgeForPost(data);
      const text = String(data.text || '').slice(0, 1000);
      const ok = text && bridge && bridge.send({ type: 'tick', text, checked: !!data.checked });
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: !!ok }));
    });
    return;
  }
  // the left panel's web-page chats: the list, and "Copy into the council"
  if (req.method === 'GET' && url === '/page-chats') {
    res.writeHead(200, JSON_HEAD).end(JSON.stringify(pageChatList()));
    return;
  }
  if (req.method === 'POST' && url === '/page-chats/copy') {
    readBody(req, res, 1000, data => {
      pageChatCopy(data).then(r => res.writeHead(200, JSON_HEAD).end(JSON.stringify(r)));
    });
    return;
  }
  // the left panel: rename, move, archive or delete a row (see panelRequest)
  if (req.method === 'POST' && url === '/panel') {
    readBody(req, res, 4000, data => {
      panelRequest(data).then(r => res.writeHead(200, JSON_HEAD).end(JSON.stringify(r)));
    });
    return;
  }
  if (req.method === 'POST' && url === '/permission') {
    readBody(req, res, 1000, data => {
      const bridge = bridgeForPost(data);
      // the answer names the question it answers (one bot's question at a
      // time is on screen; the next waits behind it in the controller)
      const answer = { type: 'permission_response', allow: !!data.allow };
      if (typeof data.request_id === 'string' && data.request_id) answer.request_id = data.request_id.slice(0, 200);
      const ok = bridge && bridge.send(answer);
      // the default-deny stays armed until an answer actually reached the bot
      if (ok) clearTimeout(bridge.permTimer);
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: !!ok }));
    });
    return;
  }
  if (req.method === 'POST' && url === '/choice') {
    readBody(req, res, 1000, data => {
      const bridge = bridgeForPost(data);
      const index = Number.isInteger(data.index) && data.index >= 0 ? data.index : null;
      // the answer names the question it answers (one at a time is on
      // screen; the next waits behind it in the bridge)
      const answer = { type: 'choice_response', index };
      if (typeof data.request_id === 'string' && data.request_id) answer.request_id = data.request_id.slice(0, 200);
      const ok = bridge && bridge.send(answer);
      if (ok) clearTimeout(bridge.choiceTimer);
      res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ok: !!ok }));
    });
    return;
  }
  // --- billing: which auth each agent runs on ----------------------------
  // Status and the MODE switch are open to anyone the gate already trusts —
  // they are preferences, and changing one from a phone is the whole point of
  // a hosted council. A KEY is different: it may only be written from this
  // machine, exactly as in Discuss. cloudflared's hop arrives on loopback too,
  // so isLocalDirect is the three-part test (Host + no proxy headers + loopback
  // peer), not a socket check.
  //
  // Nothing here ever answers with a key. Every response is built from
  // keys.status(), which knows only "set" or "unset".
  if (url === '/keys' || url === '/keys/remove' || url === '/key-mode') {
    const local = isLocalDirect(req);
    const snapshot = () => ({
      ok: true, ...keys.status(COUNCIL_MODES),
      overrides_login: keys.KEY_OVERRIDES_LOGIN, local,
    });
    if (req.method === 'GET' && url === '/keys') {
      res.writeHead(200, JSON_HEAD).end(JSON.stringify(snapshot()));
      return;
    }
    if (req.method === 'POST' && url === '/key-mode') {
      readBody(req, res, 2000, data => {
        // refusing 'key' with nothing stored is not pedantry: the CLIs would
        // quietly fall back to the login and the switch would be a lie
        if (String(data.mode) === 'key' && !keys.keyIsSet(data.agent)) {
          res.writeHead(400, JSON_HEAD).end(JSON.stringify({
            ok: false, error: `no ${data.agent} key saved — add one from the machine this server runs on`,
          }));
          return;
        }
        const r = COUNCIL_MODES.setMode(data.agent, data.mode);
        if (!r.ok) { res.writeHead(400, JSON_HEAD).end(JSON.stringify(r)); return; }
        const applies = retireIdleBridges(`${agentName(data.agent)}'s billing changed`);
        res.writeHead(200, JSON_HEAD).end(JSON.stringify({ ...snapshot(), applies }));
      });
      return;
    }
    if (req.method === 'POST' && (url === '/keys' || url === '/keys/remove')) {
      if (!local) {
        req.resume();
        res.writeHead(403, JSON_HEAD).end(JSON.stringify({
          ok: false, error: 'API keys can only be set from the machine this server runs on',
        }));
        return;
      }
      readBody(req, res, 4000, data => {
        const r = url === '/keys' ? keys.setKey(data.agent, data.key) : keys.removeKey(data.agent);
        if (!r.ok) { res.writeHead(400, JSON_HEAD).end(JSON.stringify(r)); return; }
        // a removed key can strand a mode on 'key': fall back to 'auto', which
        // is the same answer ("subscription") without the false promise
        if (url === '/keys/remove' && COUNCIL_MODES.modeOf(data.agent) === 'key') {
          COUNCIL_MODES.setMode(data.agent, 'auto');
        }
        const applies = retireIdleBridges(`${agentName(data.agent)}'s API key changed`);
        res.writeHead(200, JSON_HEAD).end(JSON.stringify({
          ...snapshot(), ...(r.removed === undefined ? {} : { removed: r.removed }),
          applies,
        }));
      });
      return;
    }
    res.writeHead(404, JSON_HEAD).end('{"ok":false,"error":"not found"}');
    return;
  }
  res.writeHead(404, JSON_HEAD).end('{"ok":false,"error":"not found"}');
}

// One bad request or a bot process that vanished mid-write must not take
// every open chat down with it: log the error in full and keep serving.
function logUncaught(kind, err) {
  console.error(`[council] ${kind} (still serving):`, (err && err.stack) || err);
}

if (process.env.COUNCIL_NO_LISTEN !== '1') {
  process.on('uncaughtException', err => logUncaught('uncaught error', err));
  process.on('unhandledRejection', err => logUncaught('unhandled promise rejection', err));
  acquireLock();
  ensurePrimary();
  // Doc comments addressed to a bot are answered in the Doc (docs/google-doc-watcher.md)
  if (HOSTED) import('./gdoc-watch.mjs').then(m => m.startGdocWatch({ home: HOME }));
  // the token is checked once, before the request is routed (the routes ask synchronously)
  const server = http.createServer(async (req, res) => { await AUTH.resolve(req); handler(req, res); });
  // WS is the browser's primary live-event transport (SSE is the fallback):
  // same auth gate as every request, same hello + history replay as /events
  attachWs(server, {
    path: '/ws',
    authorize: req => {
      // A live-dictation ticket (the owner's Hub page, via the companion's
      // /hub-link/live pipe; frontends/shared/live-ticket.mjs) opens Cohere
      // live dictation and NOTHING else: never the event stream.
      const q = new URL(req.url, 'http://localhost').searchParams;
      if (q.has('ticket')) return q.get('dictation') === 'cohere' && liveTicketOk(q.get('ticket'), req.headers.origin);
      return AUTH.resolve(req).then(() => authorized(req));
    },
    onOpen(ws, req) {
      const dictation = new URL(req.url, 'http://localhost').searchParams.get('dictation');
      if (dictation === 'cohere') {
        // Cohere live: the one worker that also serves POST /transcribe (cohere-transcribe.mjs COHERE_JOBS)
        attachCohereLive(ws, { broker: cohereBroker() });
        return;
      }
      if (dictation === 'claude') {
        // Same existing authenticated WS connection path; no extra tunnel or policy.
        attachClaudeDictation(ws);
        return;
      }
      if (presenceOnly(req)) {
        ws.send(JSON.stringify(presence.snapshot()));
        presenceWs.add(ws);
        ws.onclose = () => presenceWs.delete(ws);
        return;
      }
      const { bridge: b, error } = attachTarget(chatParamOf(req && req.url));
      replayTo(ev => ws.send(JSON.stringify(ev)), b, error, cursorOf(req && req.url));
      b.attach(ws, 'ws');
      ws.onclose = () => ws.councilBridge.detach(ws);
    },
  });
  server.listen(PORT, '127.0.0.1', () => {
    prewarmCohere();   // only when BOTFERENCE_COHERE_PREWARM=1 (default: lazy)
    console.log(`Council live at http://localhost:${server.address().port} — workspace: ${ROOT}`);
    if (AUTH.mode() !== 'open') console.log(`hosted mode: ${AUTH.mode() === 'access' ? 'Cloudflare Access sign-in (council-access.json)' : 'password-gated (COUNCIL_PASSWORD)'}`);
    if (NO_AUTH && HOSTED) console.log('WARNING: --no-auth — this server answers ANYONE who reaches it');
  });
  // heartbeat: keeps tunnel/proxy connections warm and lets dead clients
  // surface — an SSE comment (EventSource ignores it) and a WS ping event
  setInterval(() => {
    // A full heartbeat snapshot lets clients detect stale/lost transports
    // and recover without an event cursor or transcript replay.
    publishPresence(presence.snapshot());
    for (const b of bridges.values()) {
      // the comment keeps proxies warm; the ping EVENT is what the page can
      // hear (EventSource hides comments) and counts as the stream alive
      for (const res of b.clients) res.write(': ping\n\ndata: {"type":"ping"}\n\n');
      for (const ws of b.wsClients) ws.send('{"type":"ping"}');
    }
  }, SSE_HEARTBEAT_MS).unref();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => {
    for (const b of [...bridges.values()]) despawnBridge(b);
    process.exit(0);
  });
}
