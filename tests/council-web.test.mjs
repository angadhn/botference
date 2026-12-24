// Council-web end-to-end tests: server boot, SSE relay + history replay,
// verbatim input delivery to the bridge, the hosted password gate, --no-auth,
// the shared tunnel helper, and a happy-dom smoke of the chat UI.
// The bridge is stubbed (tests/fixtures/fake-council-bridge.mjs) for CI
// determinism — no python, no agent CLIs.
//
// Run:  node --test tests/council-web.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HOME = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SERVER = path.join(HOME, 'frontends', 'council', 'server.mjs');
const FAKE = path.join(HOME, 'tests', 'fixtures', 'fake-council-bridge.mjs');

function freePort() {
  // ephemeral OS port; never the conventional deployment ports (4177/4180/4187)
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => [4177, 4180, 4187].includes(port) ? resolve(freePort()) : resolve(port));
    });
  });
}

// Every variable frontends/shared/keys.mjs takes authority over. Stripped from
// the base environment of every test server so a developer's REAL key can
// never reach a fixture file or an assertion — tests put their own
// (obviously fake) values back through `env`.
const AUTH_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_AWS_API_KEY',
  'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_AUTH_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN',
];
function cleanEnv() {
  const e = { ...process.env };
  for (const v of AUTH_VARS) delete e[v];
  return e;
}

async function startServer({ hosted = false, noauth = false, env = {}, access = null } = {}) {
  const port = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'council-'));
  const rx = path.join(root, 'rx.txt');
  // keys are written to a THROWAWAY secrets dir: no test ever reads or writes
  // the real ~/.botference/discuss-keys.json
  const secrets = path.join(root, 'secrets');
  // `access`: the council's Cloudflare Access settings, written into the throwaway secrets dir before it starts
  if (access) { fs.mkdirSync(secrets, { recursive: true }); fs.writeFileSync(path.join(secrets, 'council-access.json'), JSON.stringify(access)); }
  const args = [SERVER];
  if (hosted) args.push('--hosted');
  if (noauth) args.push('--no-auth');
  const proc = spawn(process.execPath, args, {
    env: {
      ...cleanEnv(),
      PORT: String(port),
      BOTFERENCE_PROJECT_ROOT: root,
      BOTFERENCE_HOME: HOME,
      BOTFERENCE_SECRETS_DIR: secrets,
      COUNCIL_BRIDGE_CMD: JSON.stringify([process.execPath, FAKE, rx]),
      COUNCIL_PASSWORD: hosted && !noauth ? 'test-pw' : '',
      // a hosted council starts the Doc-comment watcher: never the real one
      // in a test (tests/council-gdoc-watch.test.mjs checks it with a fake)
      BOTFERENCE_GDOC_WATCH: '0',
      ...(access ? { ACCESS_TEST_CERTS: '1' } : {}),
      ...env,
    },
  });
  let out = '';
  proc.stdout.on('data', c => { out += c; });
  proc.stderr.on('data', c => { out += c; });
  const deadline = Date.now() + 15000;
  while (!/Council live at/.test(out)) {
    if (Date.now() > deadline) { proc.kill(); throw new Error(`server did not start:\n${out}`); }
    await new Promise(r => setTimeout(r, 50));
  }
  // the boot bridge records the auth environment it was handed a beat after
  // the listen log; wait for that line so the billing tests can count spawns
  const envDeadline = Date.now() + 5000;
  while (!fs.existsSync(`${rx}.env`) && Date.now() < envDeadline) {
    await new Promise(r => setTimeout(r, 25));
  }
  return {
    proc, port, root, rx, secrets, base: `http://127.0.0.1:${port}`,
    keysFile: path.join(secrets, 'discuss-keys.json'),
    modesFile: path.join(root, '.botference', 'council', 'key-modes.json'),
    // one JSON object per bridge spawn: the auth variables that process was
    // actually handed (fake-council-bridge.mjs writes it)
    spawnEnvs: () => (fs.existsSync(`${rx}.env`)
      ? fs.readFileSync(`${rx}.env`, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
      : []),
    // a bridge child that is still exiting can write into the workspace while
    // it is being removed; the temp dir is not the assertion, so retry a
    // couple of times and never fail a test over housekeeping
    stop: () => {
      proc.kill();
      for (let i = 0; i < 3; i++) {
        try { fs.rmSync(root, { recursive: true, force: true }); return; } catch { }
      }
    },
  };
}

// read SSE events from /events until pred(events) or timeout
async function sseUntil(base, pred, { headers = {}, timeout = 8000, query = '' } = {}) {
  const ac = new AbortController();
  const r = await fetch(`${base}/events${query}`, { headers, signal: ac.signal });
  assert.equal(r.status, 200);
  const reader = r.body.getReader();
  const events = [];
  let buf = '';
  const deadline = Date.now() + timeout;
  try {
    while (Date.now() < deadline) {
      const { value, done } = await Promise.race([
        reader.read(),
        new Promise(res => setTimeout(() => res({ value: null, done: false }), 200)),
      ]);
      if (done) break;
      if (value) {
        buf += Buffer.from(value).toString('utf8');
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, i); buf = buf.slice(i + 2);
          const m = /^data: (.*)$/m.exec(chunk);
          if (m) { try { events.push(JSON.parse(m[1])); } catch { } }
        }
      }
      if (pred(events)) return events;
    }
  } finally { ac.abort(); }
  throw new Error(`SSE predicate not met; got: ${events.map(e => e.type).join(',')}`);
}

const post = (base, url, body, headers = {}) =>
  fetch(base + url, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'content-type': 'application/json', ...headers },
  });

// ---------------------------------------------------------------- server

test('GET /project-contents lists a project folder, shallow, and refuses to leave it', async t => {
  const s = await startServer();
  t.after(s.stop);
  const dir = path.join(s.root, 'projects', 'demo');
  fs.mkdirSync(path.join(dir, 'figures'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'figures', 'raw'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'PROJECT.md'), '# Demo\n');
  fs.writeFileSync(path.join(dir, 'figures', 'fig1.png'), 'x'.repeat(2048));
  fs.writeFileSync(path.join(dir, '.secret'), 'no');
  fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });

  const r = await fetch(`${s.base}/project-contents?id=demo`);
  assert.equal(r.status, 200);
  const d = await r.json();
  const names = d.files.map(f => f.path);
  assert.ok(names.includes('PROJECT.md'));
  assert.ok(names.includes('figures'));
  assert.ok(names.includes('figures/fig1.png'), 'one level inside a folder');
  assert.ok(!names.includes('figures/raw/'), 'and no further — the walk is shallow');
  assert.ok(!names.some(n => n.startsWith('.')), 'dotfiles are never listed');
  assert.ok(!names.includes('node_modules'), 'nor the noise directories');
  const fig = d.files.find(f => f.path === 'figures/fig1.png');
  assert.equal(fig.size, 2048);
  assert.equal(fig.depth, 1);
  const raw = d.files.find(f => f.path === 'figures/raw');
  assert.equal(raw.truncated, true, 'a folder it did not walk says so');

  // it can only ever name a project folder — the id is not a path
  for (const bad of ['', '..', '.hidden', 'a/b']) {
    const bad_r = await fetch(`${s.base}/project-contents?id=${encodeURIComponent(bad)}`);
    assert.ok(bad_r.status >= 400, `${JSON.stringify(bad)} is refused (${bad_r.status})`);
  }
  const http = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/project-contents?id=%2e%2e%2fwork' },
      res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
  assert.ok(status >= 400, 'an encoded escape is refused too');
});

test('local mode: boots, serves the app shell + assets, replays bridge history over SSE', async t => {
  const s = await startServer();
  t.after(s.stop);
  const page = await fetch(`${s.base}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /botference/);
  assert.match(html, /What shall we think about\?/);
  for (const a of ['/assets/app.js', '/assets/style.css']) {
    assert.equal((await fetch(s.base + a)).status, 200, `${a} serves`);
  }
  // asset path traversal stays blocked (raw request — fetch/URL would
  // normalize the encoded dot segments away client-side)
  const http = await import('node:http');
  const status = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/assets/%2e%2e/server.mjs' },
      r => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  assert.equal(status, 403);
  // events the fake bridge emitted BEFORE we connected arrive via history replay
  const events = await sseUntil(s.base, evs =>
    evs.some(e => e.type === 'hello') &&
    evs.some(e => e.type === 'completion_context') &&
    evs.some(e => e.type === 'projects') &&
    evs.some(e => e.type === 'ready'));
  const ctx = events.find(e => e.type === 'completion_context');
  assert.ok(ctx.global.includes('/status'));
  const projects = events.find(e => e.type === 'projects');
  assert.equal(projects.projects[0].title, 'Demo project');
  const hello = events.find(e => e.type === 'hello');
  assert.equal(hello.noauth, false);
});

test('POST /input reaches the bridge verbatim; SSE relays echo, stream, and final room', async t => {
  const s = await startServer();
  t.after(s.stop);
  const r = await post(s.base, '/input', { text: '/status' });
  assert.deepEqual(await r.json(), { ok: true });
  const events = await sseUntil(s.base, evs =>
    evs.some(e => e.type === 'user_echo') &&
    evs.some(e => e.type === 'stream' && e.kind === 'text_delta') &&
    evs.some(e => e.type === 'room' && e.speaker === 'claude'));
  assert.equal(events.find(e => e.type === 'user_echo').text, '/status');
  assert.equal(fs.readFileSync(s.rx, 'utf8'), '/status\n', 'slash command delivered verbatim');
  const room = events.find(e => e.type === 'room' && e.speaker === 'claude');
  assert.equal(room.text, 'echo: /status');
  assert.equal(room.stream_id, 's1');
  // the replayed history coalesces consecutive deltas of one stream; a client
  // connecting mid-turn may still see the tail delta live, so assert on the
  // combined text rather than an exact event count
  const deltas = events.filter(e => e.type === 'stream' && e.kind === 'text_delta');
  assert.ok(deltas.length <= 2, 'history replay coalesced the deltas');
  assert.equal(deltas.map(d => d.text).join(''), 'thinking about your message');
});

test('completion_context is pinned: replayed to clients that connect after a clear_panes history wipe', async t => {
  const s = await startServer();
  t.after(s.stop);
  // let the bridge's startup burst land, then wipe the history (resume shape)
  await sseUntil(s.base, evs => evs.some(e => e.type === 'ready'));
  await post(s.base, '/input', { text: '/trigger-clear' });
  const events = await sseUntil(s.base, evs =>
    evs.some(e => e.type === 'room' && /fresh chat/.test(e.text)));
  // a client connecting AFTER the wipe still gets the completion context
  // (pinned outside history), so slash autocomplete survives chat switches
  const ctx = events.find(e => e.type === 'completion_context');
  assert.ok(ctx, 'completion_context replayed post-wipe');
  assert.ok(ctx.global.includes('/status'));
});

test('choice and permission requests round-trip through /choice and /permission', async t => {
  const s = await startServer();
  t.after(s.stop);
  await post(s.base, '/input', { text: '/trigger-choice' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'choice_request'));
  // the answer names the question it answers, and the server passes it on
  await post(s.base, '/choice', { index: 1, request_id: 'c1' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && /choice answered: 1 for c1/.test(e.text)));
  await post(s.base, '/input', { text: '/trigger-permission' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'permission_request'));
  await post(s.base, '/permission', { allow: false });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && /permission: false/.test(e.text)));
});

test('hosted mode: password gate + HMAC cookie; ungated requests are denied', async t => {
  const s = await startServer({ hosted: true });
  t.after(s.stop);
  // document request without auth -> the gate page, not the app
  const gate = await fetch(`${s.base}/`, { headers: { accept: 'text/html' } });
  assert.equal(gate.status, 401);
  assert.match(await gate.text(), /password-protected/);
  // JSON/POST without auth -> plain 401 JSON (no basic-auth popup header)
  const inp = await post(s.base, '/input', { text: 'hi' });
  assert.equal(inp.status, 401);
  assert.equal(inp.headers.get('www-authenticate'), null);
  // wrong password -> gate again
  const bad = await fetch(`${s.base}/auth`, {
    method: 'POST', body: 'password=nope&next=%2F',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(bad.status, 401);
  // right password -> cookie + redirect; cookie unlocks the app and POSTs
  const good = await fetch(`${s.base}/auth`, {
    method: 'POST', body: 'password=test-pw&next=%2F', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  assert.equal(good.status, 303);
  const cookie = good.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^council_auth=/);
  assert.equal((await fetch(`${s.base}/`, { headers: { cookie } })).status, 200);
  const ok = await post(s.base, '/input', { text: '/status' }, { cookie });
  assert.deepEqual(await ok.json(), { ok: true });
});

test('--hosted --no-auth: no gate, hello advertises noauth for the warning banner', async t => {
  const s = await startServer({ hosted: true, noauth: true });
  t.after(s.stop);
  assert.equal((await fetch(`${s.base}/`, { headers: { accept: 'text/html' } })).status, 200);
  const events = await sseUntil(s.base, evs => evs.some(e => e.type === 'hello'));
  assert.equal(events.find(e => e.type === 'hello').noauth, true);
});

test('second server on the same workspace is refused (council-web.lock)', async t => {
  const s = await startServer();
  t.after(s.stop);
  const port = await freePort();
  // a second full server against the same workspace root must refuse the lock
  const proc = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, PORT: String(port), BOTFERENCE_PROJECT_ROOT: s.root,
      BOTFERENCE_HOME: HOME, COUNCIL_BRIDGE_CMD: JSON.stringify([process.execPath, FAKE]),
    },
  });
  let err = '';
  proc.stderr.on('data', c => { err += c; });
  const code = await new Promise(res => proc.on('exit', res));
  assert.equal(code, 1);
  assert.match(err, /another council web server/);
});

test('SSE transport hygiene: padded flushed first chunk, proxy headers, comment heartbeat', async t => {
  // proxies/CDN edges (cloudflared quick tunnels included) buffer small first
  // chunks and idle streams: /events must open with an ~2KB comment pad,
  // anti-buffering headers, and a periodic comment heartbeat
  const s = await startServer({ env: { SSE_HEARTBEAT_MS: '120' } });
  t.after(s.stop);
  const http = await import('node:http');
  const { headers, firstChunk, body } = await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port: s.port, path: '/events' }, r => {
      let first = null, all = '';
      r.on('data', c => { const str = c.toString('utf8'); if (first === null) first = str; all += str; });
      setTimeout(() => { req.destroy(); resolve({ headers: r.headers, firstChunk: first, body: all }); }, 600);
    });
    req.on('error', reject);
  });
  assert.equal(headers['content-type'], 'text/event-stream');
  assert.equal(headers['cache-control'], 'no-store');
  assert.equal(headers['x-accel-buffering'], 'no');
  assert.match(headers.connection || '', /keep-alive/i);
  // first bytes are an SSE comment pad of >= 2KB, ahead of any data event
  assert.equal(firstChunk[0], ':', 'stream opens with a comment pad');
  const padEnd = body.indexOf('\n\n');
  assert.ok(padEnd >= 2048, `pad is >= 2KB (got ${padEnd})`);
  assert.ok(body.indexOf(':') < body.indexOf('data:'), 'pad precedes the first event');
  assert.match(body, /data: \{"type":"hello"/, 'hello arrives after the pad');
  // >= 2 heartbeats in 600ms at a 120ms interval
  const beats = (body.match(/: ping\n\n/g) || []).length;
  assert.ok(beats >= 2, `comment heartbeats flow (got ${beats})`);
  // …and a ping EVENT the page can hear (EventSource hides comments), with
  // the interval announced in the hello so the page can tell a dead stream
  assert.ok((body.match(/data: \{"type":"ping"\}\n\n/g) || []).length >= 2, 'ping events flow');
  assert.match(body, /data: \{"type":"hello"[^\n]*"heartbeat_ms":120/);
});

test('WebSocket transport: hello + history replay + live events; gate enforced when hosted', async t => {
  // WS is the primary browser transport because cloudflared buffers streamed
  // HTTP bodies (SSE stalls through tunnels); it must carry the same events
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  const c = await wsConnect({ host: '127.0.0.1', port: s.port });
  t.after(() => c.close());
  const hello = await c.next(e => e.type === 'hello');
  assert.equal(hello.noauth, false);
  await c.next(e => e.type === 'projects');           // history replayed over WS
  await c.next(e => e.type === 'completion_context');
  await c.next(e => e.type === 'replay_done');        // explicit replay boundary
  await post(s.base, '/input', { text: '/status' });  // live events flow over WS
  await c.next(e => e.type === 'user_echo' && e.text === '/status');
  await c.next(e => e.type === 'room' && e.speaker === 'claude' && e.text === 'echo: /status');

  // hosted: the upgrade request passes the same gate as every HTTP request
  const h = await startServer({ hosted: true });
  t.after(h.stop);
  await assert.rejects(wsConnect({ host: '127.0.0.1', port: h.port }), /401/);
  const auth = await fetch(`${h.base}/auth`, {
    method: 'POST', body: 'password=test-pw&next=%2F', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  const gated = await wsConnect({ host: '127.0.0.1', port: h.port, headers: { cookie } });
  t.after(() => gated.close());
  await gated.next(e => e.type === 'hello');
});

// ------------------------------------------------------------ bridge pool

test('bridge pool: ?chat=<sid> runs a second concurrent bridge; POSTs route by bridge id; streams stay isolated', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  // tab A: default attach — the primary bridge
  const a = await wsConnect({ host: '127.0.0.1', port: s.port });
  t.after(() => a.close());
  const helloA = await a.next(e => e.type === 'hello');
  assert.ok(helloA.bridge_id, 'hello names the bridge this tab is attached to');
  await a.next(e => e.type === 'replay_done');
  // tab B: asks for a different chat — a second bridge spawns and is told to
  // /resume it (no sessions dir in the test root, so the check is permissive)
  const b = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=sidB0001' });
  t.after(() => b.close());
  const helloB = await b.next(e => e.type === 'hello');
  assert.ok(helloB.bridge_id, 'second tab gets a bridge');
  assert.notEqual(helloB.bridge_id, helloA.bridge_id, 'a DIFFERENT bridge than tab A');
  assert.equal(helloB.chat, 'sidB0001', 'hello names the chat the tab asked for');
  assert.equal(helloB.resuming, true, 'a fresh bridge advertises its in-flight /resume');
  await b.next(e => e.type === 'replay_done');
  // the fake bridge answers the queued /resume with an echo turn — that turn
  // completing proves the spawn-time /resume reached bridge B
  await b.next(e => e.type === 'room' && e.text === 'echo: /resume sidB0001', 8000);
  assert.match(fs.readFileSync(s.rx, 'utf8'), /^\/resume sidB0001$/m, 'the spawn-time /resume reached bridge B');
  // input named for bridge B lands in B's chat and streams ONLY to tab B
  await post(s.base, '/input', { text: 'hello-B', bridge: helloB.bridge_id });
  await b.next(e => e.type === 'user_echo' && e.text === 'hello-B');
  await b.next(e => e.type === 'room' && e.text === 'echo: hello-B');
  // input named for bridge A lands in A's chat and streams ONLY to tab A
  await post(s.base, '/input', { text: 'hello-A', bridge: helloA.bridge_id });
  await a.next(e => e.type === 'user_echo' && e.text === 'hello-A');
  await a.next(e => e.type === 'room' && e.text === 'echo: hello-A');
  assert.ok(!a.events.some(e => e.type === 'user_echo' && e.text === 'hello-B'),
    "tab A never sees tab B's traffic");
  assert.ok(!b.events.some(e => e.type === 'user_echo' && e.text === 'hello-A'),
    "tab B never sees tab A's traffic");
  // a typed /resume of a chat another bridge drives is not forwarded (it
  // would fork the session) — the tab is told to reattach instead. The fake
  // bridges both report active session abc12345; bridge A owns it first.
  const r = await post(s.base, '/input', { text: '/resume abc12345', bridge: helloB.bridge_id });
  assert.deepEqual(await r.json(), { ok: true, switch: 'abc12345' });
  assert.ok(!b.events.some(e => e.type === 'user_echo' && e.text === '/resume abc12345'),
    'the intercepted /resume was not echoed or forwarded');
});

test('bridge pool: a projects snapshot from one bridge fans out to every tab, re-marked per chat', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  // tab A on the primary bridge (its chat: abc12345, per the fake's startup)
  const a = await wsConnect({ host: '127.0.0.1', port: s.port });
  t.after(() => a.close());
  await a.next(e => e.type === 'hello');
  await a.next(e => e.type === 'replay_done');
  // tab B spawns a second bridge that resumes sidB0001; its post-resume
  // snapshot (listing sidB0001 + abc12345) is workspace state
  const b = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=sidB0001' });
  t.after(() => b.close());
  await b.next(e => e.type === 'hello');
  await b.next(e => e.type === 'replay_done');
  // the snapshot reaches TAB A (cross-bridge fanout), re-marked so tab A's
  // own chat stays the active one
  const pA = await a.next(e => e.type === 'projects' &&
    ((e.projects[0] || {}).sessions || []).some(x => x.session_id === 'sidB0001'), 8000);
  const rowsA = Object.fromEntries(pA.projects[0].sessions.map(x => [x.session_id, x.active]));
  assert.equal(rowsA.abc12345, true, "tab A keeps its own chat flagged active");
  assert.equal(rowsA.sidB0001, false, "the other tab's chat is not active for tab A");
  // and tab B's copy of the same snapshot marks sidB0001 active instead
  const pB = await b.next(e => e.type === 'projects' &&
    ((e.projects[0] || {}).sessions || []).some(x => x.session_id === 'sidB0001'), 8000);
  const rowsB = Object.fromEntries(pB.projects[0].sessions.map(x => [x.session_id, x.active]));
  assert.equal(rowsB.sidB0001, true, "tab B sees its own chat active");
  assert.equal(rowsB.abc12345, false);
  // a LATER tab connecting to the primary replays the freshest snapshot —
  // not the primary's own stale startup listing
  const c2 = await wsConnect({ host: '127.0.0.1', port: s.port });
  t.after(() => c2.close());
  const pC = await c2.next(e => e.type === 'projects');
  assert.ok((pC.projects[0].sessions || []).some(x => x.session_id === 'sidB0001'),
    'replay serves the globally freshest snapshot');
  await c2.next(e => e.type === 'replay_done');
});

test('bridge pool: there is no open-chat limit — past COUNCIL_MAX_CHATS a watched chat still opens', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  // park threshold of 1: every bridge below is watched, so none can be parked
  const s = await startServer({ env: { COUNCIL_MAX_CHATS: '1' } });
  t.after(s.stop);
  const a = await wsConnect({ host: '127.0.0.1', port: s.port });
  t.after(() => a.close());
  const helloA = await a.next(e => e.type === 'hello');
  await a.next(e => e.type === 'replay_done');
  const seen = new Set([helloA.bridge_id]);
  for (const sid of ['sidC0001', 'sidC0002']) {
    const c = await wsConnect({ host: '127.0.0.1', port: s.port, path: `/ws?chat=${sid}` });
    t.after(() => c.close());
    const hello = await c.next(e => e.type === 'hello');
    assert.equal(hello.chat, sid, `${sid} opens on its own bridge`);
    assert.ok(!seen.has(hello.bridge_id), 'a new bridge, not the fallback');
    seen.add(hello.bridge_id);
    assert.ok(!c.events.some(e => e.type === 'route_error'), 'no "limit reached" refusal');
  }
});

test('bridge pool: an unknown chat id falls back to the primary bridge with a route_error', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  // a real sessions dir exists -> the server can (and does) validate ids
  fs.mkdirSync(path.join(s.root, 'work', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(s.root, 'work', 'sessions', 'realsid01.json'), '{}');
  const c = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=nope9999' });
  t.after(() => c.close());
  const err = await c.next(e => e.type === 'route_error');
  assert.match(err.error, /chat not found/);
  const hello = await c.next(e => e.type === 'hello');
  assert.ok(hello.bridge_id, 'still attached (to the primary bridge)');
  assert.equal(hello.resuming, false);
  // a KNOWN id passes validation and gets its own bridge
  const d = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=realsid01' });
  t.after(() => d.close());
  const helloD = await d.next(e => e.type === 'hello');
  assert.equal(helloD.chat, 'realsid01');
  assert.notEqual(helloD.bridge_id, hello.bridge_id);
  assert.ok(!d.events.some(e => e.type === 'route_error'));
});

test('opening a saved chat: the new bot process\'s start-up lines never reach the page — only the saved chat does', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  const c = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=idle0001' });
  t.after(() => c.close());
  const hello = await c.next(e => e.type === 'hello');
  assert.equal(hello.resuming, true);
  // the resume's own turn arrives, then its ready
  await c.next(e => e.type === 'room' && e.text === 'echo: /resume idle0001', 8000);
  await c.next(e => e.type === 'ready');
  const after = c.events.slice(c.events.indexOf(hello));
  assert.ok(!after.some(e => e.type === 'room' && /Council room ready/.test(e.text)),
    'the throwaway start-up line is held back');
  assert.equal(after.filter(e => e.type === 'ready').length, 1,
    'only the ready that ends the resume reaches the page — the start-up ready would end the switch early');
  assert.ok(after.some(e => e.type === 'completion_context'), 'the command list still arrives');
  // a reload of the same chat replays nothing from the start-up either
  const d = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=idle0001' });
  t.after(() => d.close());
  const helloD = await d.next(e => e.type === 'hello');
  assert.equal(helloD.bridge_id, hello.bridge_id, 'same live bridge');
  assert.equal(helloD.resuming, false, 'the chat is open now');
  await d.next(e => e.type === 'replay_done');
  assert.ok(!d.events.some(e => e.type === 'room' && /Council room ready/.test(e.text)));
  assert.ok(d.events.some(e => e.type === 'room' && e.text === 'echo: /resume idle0001'));
  // the first chat (no saved chat to open) still shows its start-up line
  const p = await wsConnect({ host: '127.0.0.1', port: s.port });
  t.after(() => p.close());
  await p.next(e => e.type === 'replay_done');
  assert.ok(p.events.some(e => e.type === 'room' && /Council room ready/.test(e.text)));
});

// ---------------------------------------------------------------- tunnel

test('tunnel helper: named tunnel uses `cloudflared tunnel run` with the configured name', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const argvFile = path.join(dir, 'argv.txt');
  // fake cloudflared on PATH: records argv, then sleeps like a real tunnel
  fs.writeFileSync(path.join(dir, 'cloudflared'),
    `#!/bin/bash\necho "$@" > "${argvFile}"\nsleep 5\n`, { mode: 0o755 });
  const out = execFileSync('bash', ['-c', `
    set -euo pipefail
    export PATH="${dir}:$PATH"
    export BOTFERENCE_TUNNEL=my-tunnel
    export BOTFERENCE_TUNNEL_URL=https://council.example.com
    source "${HOME}/lib/tunnel.sh"
    start_share_tunnel 4321 "${dir}/log"
    echo "kind=$TUNNEL_KIND url=$SHARE_URL"
    print_share_line "pw123" 4321 "${dir}/log"
    for _ in 1 2 3 4 5 6 7 8 9 10; do [ -s "${argvFile}" ] && break; sleep 0.2; done
    stop_share_tunnel
  `], { encoding: 'utf8' });
  assert.match(out, /kind=named url=https:\/\/council\.example\.com/);
  assert.match(out, /using named cloudflared tunnel 'my-tunnel'/);
  assert.match(out, /share this: https:\/\/council\.example\.com\s+password: pw123/);
  assert.equal(fs.readFileSync(argvFile, 'utf8').trim(),
    'tunnel run --url http://localhost:4321 my-tunnel');
});

test('tunnel helper: cloudflared missing -> start_share_tunnel returns 1', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-none-'));
  const out = execFileSync('bash', ['-c', `
    export PATH="${dir}"
    export BOTFERENCE_TUNNEL=my-tunnel
    source "${HOME}/lib/tunnel.sh"
    if start_share_tunnel 4321 "${dir}/log"; then echo started; else echo "missing rc=$?"; fi
  `], { encoding: 'utf8' });
  assert.match(out, /missing rc=1/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- UI smoke

let HAPPY = false;
try { await import('happy-dom'); HAPPY = true; } catch { }

test('UI smoke: transcript, sidebar, completions, slash input verbatim (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { GlobalWindow } = await import('happy-dom');
  const vm = await import('node:vm');
  const w = new GlobalWindow({ url: 'http://localhost/', width: 1280, height: 900 });
  t.after(() => w.happyDOM.close());
  const doc = w.document;
  const html = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'index.html'), 'utf8');
  doc.write(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ''));
  // stubs: no network in the harness
  const posts = [];
  w.fetch = async (url, opts) => {
    posts.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
    return { status: 200, json: async () => ({ ok: true }) };
  };
  w.EventSource = class { constructor() { } close() { } };
  // recording socket stub: never opens, never errors (deterministic), and
  // captures the attach URL so tests can assert which chat a (re)connect
  // asked for (?chat=<sid>)
  const wsUrls = [];
  w.WebSocket = class { constructor(url) { wsUrls.push(url); } close() { } send() { } };
  vm.createContext(w);
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'app.js'), 'utf8'), w);
  const C = w.__council;
  assert.ok(C, 'app exposes the harness handle');

  // empty state shows before any content
  assert.equal(doc.getElementById('empty').hasAttribute('hidden'), false);

  // a list of chats and projects draws the left panel: it opens on all the
  // chats, newest first, each saying which project it is filed in; a scope
  // chip narrows the list to one project
  C.handle({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 3,
    inbox_sessions: [{ session_id: 'inb00001', title: 'Loose thought', updated_at: '2026-01-01T00:00:00Z', active: false }],
    projects: [{
      id: 'p1', title: 'Demo project', active: true, session_count: 1,
      sessions: [{ session_id: 'abc12345', title: 'First chat', updated_at: new Date().toISOString(), active: false }],
    }],
  });
  const panel = doc.getElementById('projects');
  assert.match(panel.textContent, /Loose thought/);
  assert.match(panel.textContent, /First chat\s*Demo project/, 'a filed chat is listed with its project');
  assert.ok(panel.textContent.indexOf('First chat') < panel.textContent.indexOf('Loose thought'), 'newest first');
  doc.querySelector('#panel-pills [data-scope="project"][data-pid="p1"]').click();
  assert.match(panel.textContent, /First chat/);
  assert.doesNotMatch(panel.textContent, /Loose thought/, 'the scope narrows the list to the project');

  // clicking a chat re-attaches this tab's stream to that chat's bridge
  doc.querySelector('.lp-row [data-act="open"][data-sid="abc12345"]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=abc12345$/, 'switch reconnects to the target chat');
  // settle the in-flight switch (attach hello + replay boundary) for the rest
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done', count: 0 });

  // before any completion_context arrives, the seeded fallback still
  // completes slash commands (a client can otherwise boot with an empty ctx
  // when the server's history no longer holds the bridge's startup event)
  assert.equal(JSON.stringify(C.computeCompletions('/agent')), JSON.stringify(['/agents']));
  assert.equal(JSON.stringify(C.computeCompletions('/effort @claude xh')), JSON.stringify(['/effort @claude xhigh']));

  // completion popover: entries from a fake completion_context
  C.handle({ type: 'completion_context', global: ['/status', '/new', '/style-nope'], scoped: { '/model @claude ': ['claude-fable-5'] } });
  // JSON-compare: arrays from the vm realm are never reference-equal
  assert.equal(JSON.stringify(C.computeCompletions('/st')), JSON.stringify(['/status', '/style-nope']));
  assert.equal(JSON.stringify(C.computeCompletions('/model @claude fab')), JSON.stringify(['/model @claude claude-fable-5']));
  const input = doc.getElementById('input');
  input.value = '/st';
  input.dispatchEvent(new w.Event('input'));
  const pop = doc.getElementById('complete');
  assert.equal(pop.hasAttribute('hidden'), false, 'popover opens for a slash prefix');
  assert.match(pop.textContent, /\/status/);

  // typing /status and pressing Enter sends it verbatim (popover hides on
  // exact match, so Enter submits rather than completing)
  input.value = '/status';
  input.dispatchEvent(new w.Event('input'));
  assert.equal(pop.hasAttribute('hidden'), true, 'no popover on an exact command');
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts.pop(), { url: '/input', body: { bridge: 'b1', text: '/status', attachments: [] } });

  // The Enter rule follows the device. happy-dom answers every media query
  // with "matches", so this window counts as a laptop/desktop (a fine pointer
  // that can hover): plain Enter SENDS, Shift+Enter is a new line, and the
  // hint under the box says so. (⌘/Ctrl+Enter sends on every device, which is
  // what the rest of this file uses.)
  assert.match(doc.querySelector('.composer-hint').textContent, /^Enter to send/);
  // (a slash command, because a first PLAIN message opens the "where should
  // this go?" chooser instead of posting — that is tested elsewhere)
  input.value = '/status';
  input.dispatchEvent(new w.Event('input'));
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter' }));
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts.pop(), { url: '/input', body: { bridge: 'b1', text: '/status', attachments: [] } },
    'plain Enter sends with a real keyboard');
  input.value = '/status';
  input.dispatchEvent(new w.Event('input'));
  const before = posts.length;
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(posts.length, before, 'Shift+Enter does not send with a real keyboard');
  input.value = '';

  // transcript: user echo, streaming delta, final room replaces the stream
  C.handle({ type: 'user_echo', text: 'hello council' });
  assert.equal(doc.getElementById('empty').hasAttribute('hidden'), true, 'empty state yields to content');
  assert.match(doc.querySelector('.msg.user .body').textContent, /hello council/);
  C.handle({ type: 'stream', kind: 'text_delta', stream_id: 's9', model: 'claude', text: 'partial ' });
  // a delta puts the text IN HAND; the typewriter drain is what puts it on
  // screen (see the typewriter tests at the foot of this file). Stepping it by
  // hand keeps this assertion about the transcript rather than about timing.
  for (let i = 0; i < 40 && !/partial/.test(doc.querySelector('.msg.claude.streaming .body').textContent); i++) C.typeDrain();
  const streaming = doc.querySelector('.msg.claude.streaming .body');
  assert.match(streaming.textContent, /partial/);
  // the tool-run entry lands AFTER the text started streaming but must render
  // BEFORE it, as a collapsed expandable card — the reply stays last
  C.handle({ type: 'room', speaker: 'claude', stream_id: 's9:tools', text: 'Explored\n├ Read notes.md\n└ Shell ls' });
  const toolsCard = doc.querySelector('.msg.tools-msg');
  assert.ok(toolsCard, 'tool run renders as its own card');
  assert.match(toolsCard.querySelector('summary').textContent, /claude explored · 2 steps/);
  assert.match(toolsCard.querySelector('.tool-steps').textContent, /Read notes\.md/);
  assert.ok(toolsCard.nextElementSibling.classList.contains('streaming'),
    'tools card is inserted before the streaming reply');
  C.handle({ type: 'room', speaker: 'claude', stream_id: 's9', text: 'final text' });
  assert.equal(doc.querySelector('.msg.claude.streaming'), null, 'stream finalized');
  const claudeMsgs = [...doc.querySelectorAll('.msg.claude')];
  assert.match(claudeMsgs[claudeMsgs.length - 1].querySelector('.body').textContent, /final text/,
    'the reply, not the tool run, is the last thing in the turn');

  // multi-line system output (/help shape) renders as a legible block
  C.handle({ type: 'room', speaker: 'system', text: 'Chat lifecycle:\n  /new — start fresh\n  /resume — switch' });
  const sys = [...doc.querySelectorAll('.msg.system')].pop();
  assert.ok(sys.classList.contains('block'), 'multi-line system entry gets block styling');
  assert.match(sys.textContent, /\/resume — switch/);

  // choice card: options render; clicking posts the index
  C.handle({ type: 'choice_request', request_id: 'q1', prompt: 'Where should this chat live?', options: ['Stay in inbox', 'Demo project'] });
  const card = doc.querySelector('.msg.card:not(.answered)');
  assert.match(card.textContent, /Where should this chat live\?/);
  card.querySelector('button[data-i="1"]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts.pop(), { url: '/choice', body: { bridge: 'b1', index: 1, request_id: 'q1' } });
  assert.ok(card.classList.contains('answered'));

  // permission card: deny posts allow:false
  C.handle({ type: 'permission_request', model: 'codex', path: '/somewhere/file.md', reason: 'draft plan' });
  const perm = doc.querySelector('.msg.card.perm:not(.answered)');
  assert.match(perm.textContent, /file\.md/);
  perm.querySelector('button.deny').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts.pop(), { url: '/permission', body: { bridge: 'b1', allow: false } });

  // no-auth hello shows the warning banner; dismiss persists
  C.handle({ type: 'hello', noauth: true });
  assert.equal(doc.getElementById('noauth-banner').hasAttribute('hidden'), false);
  doc.getElementById('noauth-x').click();
  assert.equal(doc.getElementById('noauth-banner').hasAttribute('hidden'), true);
  assert.equal(w.localStorage.getItem('council-noauth-dismissed'), '1');

  // theme control stamps data-theme both ways
  const seg = doc.querySelector('#theme-toggle .seg-btn[data-theme-opt="dark"]');
  seg.click();
  assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');
  doc.querySelector('#theme-toggle .seg-btn[data-theme-opt="system"]').click();
  assert.equal(doc.documentElement.getAttribute('data-theme'), null);
});

test('/help opens a popup of commands (one line each) and never reaches the bridge (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { GlobalWindow } = await import('happy-dom');
  const vm = await import('node:vm');
  const w = new GlobalWindow({ url: 'http://localhost/', width: 1280, height: 900 });
  t.after(() => w.happyDOM.close());
  const doc = w.document;
  const html = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'index.html'), 'utf8');
  doc.write(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ''));
  const posts = [];
  w.fetch = async (url, opts) => {
    posts.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
    return { status: 200, json: async () => ({ ok: true }) };
  };
  w.EventSource = class { constructor() { } close() { } };
  w.WebSocket = class { constructor() { } close() { } send() { } };
  vm.createContext(w);
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'app.js'), 'utf8'), w);
  const C = w.__council;
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done', count: 0 });
  const inputPosts = () => posts.filter(p => p.url === '/input');

  // before any completion_context: the fallback table already has the rows,
  // and the terminal-only /quit is not among them
  assert.ok(C.helpRows().some(r => r.cmd === '/model'));
  assert.ok(!C.helpRows().some(r => r.cmd === '/quit'), '/quit is terminal-only');
  assert.equal(C.hintFor('/model @claude'), C.helpRows().find(r => r.cmd === '/model').hint);
  // …and that fallback IS the controller's council rows (core/botference.py
  // COMMAND_HELP), so the popup cannot drift from the terminal's /help
  let py = null;
  try {
    py = JSON.parse(execFileSync('python3', ['-c',
      'import json,sys; sys.path.insert(0, sys.argv[1]); import botference as b; ' +
      'print(json.dumps([{k: r[k] for k in ("cmd","args","hint","group")} for r in b.command_help("council")]))',
      path.join(HOME, 'core')], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
  } catch { /* no python: tests/test_command_help.py holds the table itself */ }
  if (py) {
    // JSON-compare: objects from the vm realm are never deep-equal by prototype
    assert.equal(JSON.stringify(C.helpRows().map(r => ({ cmd: r.cmd, args: r.args, hint: r.hint, group: r.group }))),
      JSON.stringify(py));
  }

  const input = doc.getElementById('input');
  for (const typed of ['/help', 'help', '  /HELP ']) {
    input.value = typed;
    input.dispatchEvent(new w.Event('input'));
    C.submit();
    await new Promise(r => setTimeout(r, 10));
    const pop = doc.getElementById('help-pop');
    assert.ok(pop && !pop.hasAttribute('hidden'), `popup opens for ${JSON.stringify(typed)}`);
    assert.equal(inputPosts().length, 0, `${JSON.stringify(typed)} is not sent to the bridge`);
    assert.equal(input.value, '', 'the box empties, as for a send');
    // Esc closes it
    doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.ok(pop.hasAttribute('hidden'), 'Esc closes it');
  }

  // the live table replaces the fallback: rows come from completion_context
  C.handle({ type: 'completion_context', global: ['/status'], scoped: {}, commands: [
    { cmd: '/status', args: '', hint: 'live status hint', group: 'Models', scope: ['tui', 'council'] },
    { cmd: '/quit', args: '', hint: 'leave', group: 'Help', scope: ['tui'] },
    { cmd: '/help', args: '', hint: 'This list', group: 'Help', scope: ['tui', 'council', 'plugin'] },
  ] });
  C.openHelp();
  const pop = doc.getElementById('help-pop');
  const rows = [...pop.querySelectorAll('.help-row')].map(r => [...r.children].map(c => c.textContent.trim()).join(' '));
  assert.deepEqual(rows, ['/status live status hint', '/help This list']);
  assert.deepEqual([...pop.querySelectorAll('.help-group h3')].map(h => h.textContent), ['Models', 'Help']);
  // the × closes it; so does a click on the backdrop
  pop.querySelector('.help-x').click();
  assert.ok(pop.hasAttribute('hidden'), '× closes it');
  doc.getElementById('help-btn').click();
  assert.ok(!pop.hasAttribute('hidden'), 'the ? button opens it');
  pop.dispatchEvent(new w.MouseEvent('mousedown', { bubbles: true }));
  assert.ok(pop.hasAttribute('hidden'), 'a click outside the card closes it');

  // the autocomplete menu shows the one-line hint beside a command
  input.value = '/sta';
  input.dispatchEvent(new w.Event('input'));
  assert.match(doc.getElementById('complete').textContent, /live status hint/);

  // …and a real command still goes through untouched
  input.value = '/status';
  input.dispatchEvent(new w.Event('input'));
  C.submit();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(inputPosts().pop().body, { bridge: 'b1', text: '/status', attachments: [] });
});

// ---------------------------------------------------------------- uploads

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('council-upload-test-bytes'),
]);
const postRaw = (base, url, body, headers = {}) =>
  fetch(base + url, { method: 'POST', body, headers: { 'content-type': 'application/octet-stream', ...headers } });

test('upload roundtrip: sniffed, stored 0600 under .botference/uploads, served back, bridge gets the exact Ink attachment schema', async t => {
  const s = await startServer();
  t.after(s.stop);
  const up = await postRaw(s.base, '/upload', PNG);
  assert.equal(up.status, 200);
  const { ok, attachment } = await up.json();
  assert.equal(ok, true);
  assert.match(attachment.url, /^\/uploads\/\d{4}-\d{2}\/[0-9a-f]{16}\.png$/);
  assert.equal(attachment.type, 'image');
  // stored inside the workspace's .botference/uploads/<yyyy-mm>/, mode 0600
  const rel = path.relative(path.join(s.root, '.botference', 'uploads'), attachment.path);
  assert.ok(!rel.startsWith('..') && /^\d{4}-\d{2}\//.test(rel), `stored in uploads tree (got ${rel})`);
  assert.equal(fs.statSync(attachment.path).mode & 0o777, 0o600);
  // served back byte-identical with an image mime
  const got = await fetch(s.base + attachment.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PNG);
  // traversal out of the uploads tree stays blocked
  const http = await import('node:http');
  const trav = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: s.port, path: '/uploads/%2e%2e/council/.auth-secret' },
      r => { r.resume(); resolve(r.statusCode); }).on('error', reject);
  });
  assert.equal(trav, 403);
  // /input forwards the attachment to the bridge in the EXACT schema the
  // Ink TUI sends: [{id, path, type:'image'}]
  const inp = await post(s.base, '/input', {
    text: 'what is this?',
    attachments: [{ id: attachment.id, path: attachment.path, type: 'image' }],
  });
  assert.deepEqual(await inp.json(), { ok: true });
  // wait for the bridge to have PROCESSED the input (its echo turn), not
  // just the server-side user_echo which is broadcast before the send
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && e.speaker === 'claude'));
  const lines = fs.readFileSync(s.rx, 'utf8').trim().split('\n');
  assert.equal(lines[0], 'what is this?');
  const att = JSON.parse(lines[1].replace(/^ATT /, ''));
  assert.deepEqual(att, [{ id: attachment.id, path: attachment.path, type: 'image' }]);
  assert.deepEqual(Object.keys(att[0]).sort(), ['id', 'path', 'type']);
  // the echo carries display URLs so reloads re-render the thumbnails
  const evs = await sseUntil(s.base, e => e.some(x => x.type === 'user_echo'));
  const echo = evs.find(e => e.type === 'user_echo');
  assert.equal(echo.attachments[0].url, attachment.url);
  // attachment-only message (no text) is allowed
  const only = await post(s.base, '/input', {
    text: '', attachments: [{ id: attachment.id, path: attachment.path, type: 'image' }],
  });
  assert.deepEqual(await only.json(), { ok: true });
});

test('PDF upload roundtrip: sniffed by %PDF magic, typed "file", served as application/pdf, bridge schema keeps the type', async t => {
  const s = await startServer();
  t.after(s.stop);
  const PDF = Buffer.from('%PDF-1.4\ncouncil-pdf-upload-test');
  const up = await postRaw(s.base, '/upload', PDF);
  assert.equal(up.status, 200);
  const { ok, attachment } = await up.json();
  assert.equal(ok, true);
  assert.match(attachment.url, /^\/uploads\/\d{4}-\d{2}\/[0-9a-f]{16}\.pdf$/);
  assert.equal(attachment.type, 'file');
  const got = await fetch(s.base + attachment.url);
  assert.equal(got.status, 200);
  assert.equal(got.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), PDF);
  // /input forwards it typed 'file' — and the type is re-derived from the
  // stored file, so a browser claiming 'image' cannot mislabel it
  const inp = await post(s.base, '/input', {
    text: 'read this',
    attachments: [{ id: attachment.id, path: attachment.path, type: 'image' }],
  });
  assert.deepEqual(await inp.json(), { ok: true });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && e.speaker === 'claude'));
  const lines = fs.readFileSync(s.rx, 'utf8').trim().split('\n');
  const att = JSON.parse(lines[1].replace(/^ATT /, ''));
  assert.deepEqual(att, [{ id: attachment.id, path: attachment.path, type: 'file' }]);
});

test('xlsx upload roundtrip: sniffed as a zip with xl/ entries, typed "file", served with the sheet mime', async t => {
  const s = await startServer();
  t.after(s.stop);
  const XLSX = Buffer.concat([
    Buffer.from([0x50, 0x4b, 0x03, 0x04]),
    Buffer.from('xl/workbook.xml council-xlsx-upload-test'),
  ]);
  const up = await postRaw(s.base, '/upload', XLSX);
  assert.equal(up.status, 200);
  const { ok, attachment } = await up.json();
  assert.equal(ok, true);
  assert.match(attachment.url, /\.xlsx$/);
  assert.equal(attachment.type, 'file');
  const got = await fetch(s.base + attachment.url);
  assert.equal(got.headers.get('content-type'),
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  const inp = await post(s.base, '/input', {
    text: 'read this sheet',
    attachments: [{ id: attachment.id, path: attachment.path, type: 'image' }],
  });
  assert.deepEqual(await inp.json(), { ok: true });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && e.speaker === 'claude'));
  const lines = fs.readFileSync(s.rx, 'utf8').trim().split('\n');
  const att = JSON.parse(lines[1].replace(/^ATT /, ''));
  assert.equal(att[0].type, 'file');
});

test('markdown upload: no magic bytes, so the filename (x-filename) names the kind; UTF-8 text is typed "file" and served as text', async t => {
  const s = await startServer();
  t.after(s.stop);
  const MD = Buffer.from('# notes\n\nsome *markdown* for the council\n');
  const up = await postRaw(s.base, '/upload', MD, { 'content-type': 'text/markdown', 'x-filename': encodeURIComponent('My notes.md') });
  const body = await up.json();
  assert.equal(up.status, 200, JSON.stringify(body));
  const { ok, attachment } = body;
  assert.equal(ok, true);
  assert.match(attachment.url, /\.md$/);
  assert.equal(attachment.type, 'file');
  const back = await fetch(s.base + attachment.url);
  assert.match(back.headers.get('content-type'), /^text\/plain/);
  assert.equal(await back.text(), MD.toString());
  // a bare .txt by name alone, no declared type
  const txt = await postRaw(s.base, '/upload', Buffer.from('plain words'), { 'x-filename': 'a.txt' });
  assert.equal(txt.status, 200);
  assert.match((await txt.json()).attachment.url, /\.txt$/);
  // binary junk that CLAIMS to be markdown is refused: text must be honest UTF-8 with no NUL
  const junk = await postRaw(s.base, '/upload', Buffer.from([0x00, 0xff, 0xfe, 0x41]), { 'content-type': 'text/markdown', 'x-filename': 'x.md' });
  assert.equal(junk.status, 400);
  // and unnamed, untyped bytes are still refused as before
  const anon = await postRaw(s.base, '/upload', Buffer.from('hello'));
  assert.equal(anon.status, 400);
});

test('Word uploads: a word/ zip is a docx, an OLE2 with a WordDocument stream is a doc (not an xls)', async t => {
  const s = await startServer();
  try {
    const DOCX = Buffer.concat([
      Buffer.from([0x50, 0x4b, 0x03, 0x04]),
      Buffer.from('word/document.xml council-docx-upload-test'),
    ]);
    const up = await (await postRaw(s.base, '/upload', DOCX)).json();
    assert.equal(up.ok, true);
    assert.match(up.attachment.url, /\.docx$/);
    assert.equal(up.attachment.type, 'file');
    const got = await fetch(s.base + up.attachment.url);
    assert.equal(got.headers.get('content-type'),
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

    // legacy .doc: OLE2 header + the UTF-16LE "WordDocument" stream name
    const DOC = Buffer.concat([
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
      Buffer.alloc(64),
      Buffer.from('WordDocument', 'utf16le'),
    ]);
    const up2 = await (await postRaw(s.base, '/upload', DOC)).json();
    assert.equal(up2.ok, true);
    assert.match(up2.attachment.url, /\.doc$/);
    assert.equal(up2.attachment.type, 'file');
  } finally { s.stop(); }
});

test('upload rejects: oversize, non-image bytes, forged attachment paths, too many attachments', async t => {
  const s = await startServer();
  t.after(s.stop);
  // > 10MB -> 413 (and nothing stored)
  const big = Buffer.alloc(11 * 1024 * 1024);
  PNG.copy(big);
  const over = await postRaw(s.base, '/upload', big);
  assert.equal(over.status, 413);
  assert.equal((await over.json()).ok, false);
  // magic-byte sniffing, not extension trust: text is refused
  const txt = await postRaw(s.base, '/upload', Buffer.from('#!/bin/sh\necho pwned'), { 'x-filename': 'x.png' });
  assert.equal(txt.status, 400);
  assert.match((await txt.json()).error, /not an image/);
  // a zip that is neither an xlsx nor a docx (no xl/ or word/ entries) is refused
  const zip = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('some/archive.txt')]);
  assert.equal((await postRaw(s.base, '/upload', zip)).status, 400);
  assert.ok(!fs.existsSync(path.join(s.root, '.botference', 'uploads'))
    || fs.readdirSync(path.join(s.root, '.botference', 'uploads')).length === 0, 'nothing stored');
  // /input refuses paths outside the uploads tree — the browser cannot make
  // the bridge read arbitrary files
  const forged = await post(s.base, '/input', {
    text: 'hi', attachments: [{ id: 'x', path: '/etc/passwd', type: 'image' }],
  });
  assert.equal(forged.status, 400);
  assert.match((await forged.json()).error, /bad attachments/);
  // max 4 per message
  const up = await (await postRaw(s.base, '/upload', PNG)).json();
  const five = Array(5).fill({ id: up.attachment.id, path: up.attachment.path, type: 'image' });
  const many = await post(s.base, '/input', { text: 'hi', attachments: five });
  assert.equal(many.status, 400);
});

test('hosted mode: /upload and /uploads/ are behind the same gate as everything else', async t => {
  const s = await startServer({ hosted: true });
  t.after(s.stop);
  assert.equal((await postRaw(s.base, '/upload', PNG)).status, 401);
  const auth = await fetch(`${s.base}/auth`, {
    method: 'POST', body: 'password=test-pw&next=%2F', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  const cookie = auth.headers.get('set-cookie').split(';')[0];
  const up = await postRaw(s.base, '/upload', PNG, { cookie });
  assert.equal(up.status, 200);
  const { attachment } = await up.json();
  assert.equal((await fetch(s.base + attachment.url)).status, 401, 'uploaded image is not public');
  assert.equal((await fetch(s.base + attachment.url, { headers: { cookie } })).status, 200);
});

test('SSE replay ends with an explicit replay_done boundary, after the whole history batch', async t => {
  const s = await startServer();
  t.after(s.stop);
  await post(s.base, '/input', { text: '/status' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && e.speaker === 'claude'));
  // a FRESH client connecting now gets: hello, history..., replay_done
  const events = await sseUntil(s.base, evs => evs.some(e => e.type === 'replay_done'));
  const iDone = events.findIndex(e => e.type === 'replay_done');
  assert.ok(iDone > 0, 'replay_done arrives');
  assert.ok(events.findIndex(e => e.type === 'user_echo') < iDone, 'history precedes the boundary');
  assert.ok(events.filter(e => e.type === 'replay_done').length === 1);
  assert.equal(typeof events[iDone].count, 'number');
});

// ------------------------------------------------- the replay cursor

// Every recorded event carries its place in the chat's history (seq) and the
// hello says which history it is (epoch). A page that reconnects naming the
// last event it holds is sent only what came after it — the fix for a phone
// that came back from the background and replayed the whole chat.
test('a reconnect that names its cursor is sent only what is new; any other cursor gets everything', async t => {
  const s = await startServer();
  t.after(s.stop);
  const first = await sseUntil(s.base, evs => evs.some(e => e.type === 'replay_done')
    && evs.some(e => e.type === 'ready'));
  const hello = first.find(e => e.type === 'hello');
  assert.equal(hello.replay, 'full', 'a page with no cursor gets the whole history');
  assert.match(hello.epoch, /^[\w.-]+$/);
  const recorded = first.filter(e => typeof e.seq === 'number');
  assert.ok(recorded.length >= 2, 'recorded events carry seq');
  assert.deepEqual(recorded.map(e => e.seq), [...recorded.map(e => e.seq)].sort((a, b) => a - b), 'in order');
  assert.equal(first.find(e => e.type === 'completion_context').seq, undefined, 'pinned context is not history');
  const done = first.find(e => e.type === 'replay_done');
  const cursor = done.head;
  assert.equal(done.seq, undefined, 'the boundary is not history');
  assert.equal(done.epoch, hello.epoch);

  // a turn happens while the page is away
  await post(s.base, '/input', { text: 'while you were out' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && e.speaker === 'claude' && /while you were out/.test(e.text)));

  // back, naming the cursor: hello says delta, and only the new turn follows
  const q = `?after=${cursor}&epoch=${encodeURIComponent(hello.epoch)}`;
  const back = await sseUntil(s.base, evs => evs.some(e => e.type === 'replay_done'), { query: q });
  assert.equal(back.find(e => e.type === 'hello').replay, 'delta');
  const fresh = back.filter(e => typeof e.seq === 'number');
  assert.ok(fresh.every(e => e.seq > cursor), 'nothing the page already holds');
  assert.deepEqual(fresh.map(e => e.type), ['user_echo', 'stream', 'room', 'ready'],
    'the echo, one coalesced stream run, the answer and its ready');
  const run = fresh.find(e => e.type === 'stream');
  assert.equal(run.text, 'thinking about your message');
  assert.equal(run.at, 0, 'the run says where in its stream it starts');
  const backDone = back.find(e => e.type === 'replay_done');
  assert.equal(backDone.replay, 'delta');
  assert.equal(backDone.count, 4);
  // still pinned context and the sidebar, which are not history
  assert.ok(back.some(e => e.type === 'completion_context'));
  assert.ok(back.some(e => e.type === 'projects'));
  // …and the chat's latest status, though it came before the cursor: a
  // top-up must never leave the page with no models, efforts or context
  const st = back.find(e => e.type === 'status');
  assert.ok(st, 'a delta carries the status');
  assert.equal(st.seq, undefined, 'pinned, not history');
  assert.equal(st.claude_model, 'claude-fable-5');
  assert.equal(st.claude_pct, 12);
  assert.ok(back.indexOf(st) < back.findIndex(e => typeof e.seq === 'number'), 'before the new events');

  // the same top-up over the WebSocket, the transport a page uses first
  const wsEvs = await new Promise((resolve, reject) => {
    const ws = new WebSocket(`${s.base.replace('http', 'ws')}/ws${q}`);
    const got = [];
    const timer = setTimeout(() => { ws.close(); reject(new Error('ws timeout: ' + JSON.stringify(got.map(e => e.type)))); }, 8000);
    ws.onmessage = m => {
      const ev = JSON.parse(m.data);
      got.push(ev);
      if (ev.type === 'replay_done') { clearTimeout(timer); ws.close(); resolve(got); }
    };
    ws.onerror = e => { clearTimeout(timer); reject(e); };
  });
  assert.equal(wsEvs.find(e => e.type === 'hello').replay, 'delta');
  assert.deepEqual(wsEvs.filter(e => typeof e.seq === 'number').map(e => e.seq), fresh.map(e => e.seq), 'the same events as over SSE');
  assert.ok(wsEvs.some(e => e.type === 'status' && e.claude_model === 'claude-fable-5'));

  // a cursor that saw only the first half of the coalesced run is sent the
  // whole run again, from its start: the page puts it in place by `at`
  const mid = run.seq - 1;
  const half = await sseUntil(s.base, evs => evs.some(e => e.type === 'replay_done'),
    { query: `?after=${mid}&epoch=${encodeURIComponent(hello.epoch)}` });
  const again = half.find(e => e.type === 'stream');
  assert.equal(again.text, 'thinking about your message');
  assert.equal(again.at, 0);

  // the cursor of another history, or one from the future, gets everything
  for (const bad of [`?after=${cursor}&epoch=elsewhere`, `?after=999999&epoch=${encodeURIComponent(hello.epoch)}`,
    `?after=-3&epoch=${encodeURIComponent(hello.epoch)}`]) {
    const all = await sseUntil(s.base, evs => evs.some(e => e.type === 'replay_done'), { query: bad });
    assert.equal(all.find(e => e.type === 'hello').replay, 'full', bad);
    assert.ok(all.some(e => e.type === 'user_echo' && e.text === 'while you were out'));
  }

  // a wiped history (a /resume, a new chat) is a new epoch: the old cursor is void
  await post(s.base, '/input', { text: '/trigger-clear' });
  const wiped = await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && /fresh chat/.test(e.text)));
  const newEpoch = wiped.find(e => e.type === 'hello').epoch;
  assert.notEqual(newEpoch, hello.epoch);
  assert.equal(wiped.find(e => e.type === 'clear_panes').epoch, newEpoch, 'the wipe carries the new epoch');
  const stale = await sseUntil(s.base, evs => evs.some(e => e.type === 'replay_done'), { query: q });
  assert.equal(stale.find(e => e.type === 'hello').replay, 'full');
});

// ------------------------------------------------- UI: scroll + cache + copy

// fresh happy-dom app instance with stubbed network + controllable scroll
// geometry (happy-dom does no layout, so the chat pane's metrics are driven
// by the test: content height grows per appended message)
async function mkHarness(t, { url = 'http://localhost/', before = null } = {}) {
  const { GlobalWindow } = await import('happy-dom');
  const vm = await import('node:vm');
  const w = new GlobalWindow({ url, width: 390, height: 844 });
  t.after(() => w.happyDOM.close());
  const doc = w.document;
  const html = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'index.html'), 'utf8');
  doc.write(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ''));
  const posts = [];
  w.fetch = async (url, opts) => {
    posts.push({ url, body: opts && opts.body ? JSON.parse(opts.body) : null });
    return { status: 200, json: async () => ({ ok: true }) };
  };
  w.EventSource = class { constructor() { } close() { } };
  // inert socket: happy-dom's real WebSocket fails ASYNCHRONOUSLY, which
  // would fire the app's reconnect resetView() mid-test and wipe the DOM.
  // Records attach URLs so tests can assert which chat a reconnect targeted.
  const wsUrls = [];
  w.WebSocket = class { constructor(url) { wsUrls.push(url); } close() { } send() { } };
  if (before) before(w);
  vm.createContext(w);
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'app.js'), 'utf8'), w);
  const C = w.__council;
  const chat = doc.getElementById('chat');
  const transcript = doc.getElementById('transcript');
  // synchronous geometry, like real layout on a scrollHeight read: every
  // transcript child is ~perMsg px tall, plus `extra` for late layout shifts
  const geo = { top: 0, client: 600, perMsg: 200, extra: 0 };
  const height = () => transcript.children.length * geo.perMsg + geo.extra;
  Object.defineProperty(chat, 'scrollHeight', { configurable: true, get: height });
  Object.defineProperty(chat, 'clientHeight', { configurable: true, get: () => geo.client });
  Object.defineProperty(chat, 'scrollTop', {
    configurable: true,
    get: () => geo.top,
    set: v => { geo.top = Math.max(0, Math.min(v, height())); },
  });
  return { w, doc, C, chat, transcript, geo, posts, wsUrls };
}

test('replay lands pinned at the bottom — no scroll work mid-replay, late layout shift re-asserted',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, chat, geo } = await mkHarness(t);
  assert.equal(C.state.transcriptMode, 'catching_up', 'boots in server-replay mode');
  // history replay: drawn in one go, so nothing scrolls message by message
  // (pinning after each one forced a layout of the whole growing transcript)
  C.handle({ type: 'hello' });
  for (let i = 0; i < 10; i++) C.handle({ type: 'room', speaker: i % 2 ? 'claude' : 'codex', text: `long replayed message ${i}` });
  geo.top = 120;
  C.handle({ type: 'room', speaker: 'claude', text: 'next burst' });
  assert.equal(chat.scrollTop, 120, 'mid-replay appends leave the scroll alone');
  // a HISTORICAL ready (replayed from server history) must not end replay mode
  C.handle({ type: 'ready' });
  assert.equal(C.state.transcriptMode, 'catching_up', 'historical ready does not end the replay');
  C.handle({ type: 'room', speaker: 'codex', text: 'after historical ready' });
  // the server boundary ends the replay: pinned at the very bottom
  C.handle({ type: 'replay_done' });
  assert.equal(C.state.transcriptMode, 'live');
  assert.equal(chat.scrollTop, chat.scrollHeight, 'replay_done pins to bottom');
  assert.equal(doc.getElementById('jump').hasAttribute('hidden'), true, 'no jump pill after landing');
  // late layout shift (fonts/images settling) after the boundary: the
  // double-rAF settle re-asserts the bottom
  geo.extra += 700;
  await new Promise(r => setTimeout(r, 120)); // let both rAF callbacks run
  assert.equal(chat.scrollTop, chat.scrollHeight, 'late layout shift is re-anchored to the bottom');
  // live streaming afterwards respects a deliberate scroll-up
  geo.top = 100; // user scrolled up
  C.handle({ type: 'room', speaker: 'claude', text: 'live message' });
  assert.equal(chat.scrollTop, 100, 'live events never yank a scrolled-up reader');
  assert.equal(doc.getElementById('jump').hasAttribute('hidden'), false, 'jump pill offers the way down');
});

// ------------------------------------------------- UI: maths

// the plugin's own KaTeX, put on the harness page the way its script tag would
async function withKatex(t, opts) {
  const h = await mkHarness(t, opts);
  const vm = await import('node:vm');
  // the page is in standards mode (index.html has its doctype); the harness's
  // written document does not say so, and KaTeX refuses quirks mode
  Object.defineProperty(h.doc, 'compatMode', { value: 'CSS1Compat' });
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'katex', 'katex.min.js'), 'utf8'), h.w);
  h.C.handle({ type: 'hello', bridge_id: 'b1' }); h.C.handle({ type: 'replay_done' });
  return h;
}
const mathsOf = el => [...el.querySelectorAll('.md-math')].map(m => [m.classList.contains('display') ? 'display' : 'inline', m.getAttribute('data-tex')]);
const said = (C, text, speaker = 'claude') => { C.handle({ type: 'room', speaker, text }); return [...C.els.transcript.querySelectorAll('.msg')].pop(); };

test('maths: what is a formula and what is not — inline, display, money, code, escapes, the unfinished',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C, doc } = await mkHarness(t);
  const p = text => C.mdInline(text, doc.createElement('p'));
  assert.deepEqual(mathsOf(p('Energy is $E = mc^2$, and \\(a+b\\) too.')), [['inline', 'E = mc^2'], ['inline', 'a+b']]);
  assert.deepEqual(mathsOf(p('$$\\int_0^1 x\\,dx$$ and \\[ y = 2 \\]')), [['display', '\\int_0^1 x\\,dx'], ['display', 'y = 2']]);
  for (const prose of ['it costs $5 and $10 together', 'from $3.50 to $4.20', 'pay $ 20 or $30 $',
    'a lone $ sign', 'an unfinished $\\frac{a}{b', 'two lines $a\nb$ never join']) {
    assert.deepEqual(mathsOf(p(prose)), [], prose);
  }
  assert.equal(p('it costs $5 and $10 together').textContent, 'it costs $5 and $10 together');
  // shell variables in prose are prose: the closing $ is never followed by a
  // letter or digit, and a candidate that reads as shell is declined
  for (const shell of ['set $HOME/$USER first', 'echo $PATH and $SHELL', 'export PATH=$HOME/bin:$PATH',
    'the $PATH$ line', 'cd ${HOME}/${PROJECT}', '$LANG.$LC_ALL', 'see $HOME/$', 'from $x$y to', 'try $1$2']) {
    const el = p(shell);
    assert.deepEqual(mathsOf(el), [], shell);
    assert.equal(el.textContent, shell, `${shell}: shown as written`);
  }
  // …and real formulas are untouched, shell-looking text beside them too
  assert.deepEqual(mathsOf(p('take $x$, then $E=mc^2$ and $\\alpha_i$.')), [['inline', 'x'], ['inline', 'E=mc^2'], ['inline', '\\alpha_i']]);
  assert.deepEqual(mathsOf(p('$HOME/$USER and $x$')), [['inline', 'x']]);
  assert.deepEqual(mathsOf(p('$AB$ is a product, $N_0$ a count, $ABC$ a triangle')), [['inline', 'AB'], ['inline', 'N_0'], ['inline', 'ABC']]);
  // inside code, a formula is code
  const code = p('run `echo $HOME and $PATH$` now');
  assert.deepEqual(mathsOf(code), []);
  assert.equal(code.querySelector('code').textContent, 'echo $HOME and $PATH$');
  const fenced = said(C, '```\nx = $a$ + $$b$$\n```');
  assert.deepEqual(mathsOf(fenced), []);
  // an escaped dollar is a dollar, and does not open a formula
  const esc = p('\\$x$ is literal, $y$ is not');
  assert.deepEqual(mathsOf(esc), [['inline', 'y']]);
  assert.match(esc.textContent, /^\$x\$ is literal/);
  // never across paragraphs
  const two = said(C, 'first $a\n\nsecond b$ ends');
  assert.deepEqual(mathsOf(two), []);
  // a human's message gets it too
  const mine = (C.handle({ type: 'user_echo', text: 'is it $\\sqrt{2}$?' }), [...C.els.transcript.querySelectorAll('.msg.user')].pop());
  assert.deepEqual(mathsOf(mine), [['inline', '\\sqrt{2}']]);
  // the loader is a named mode with a pure rule
  assert.deepEqual([...C.KATEX_LOADS], ['idle', 'loading', 'ready', 'failed']);
  for (const [f, to, ok] of [['idle', 'loading', true], ['loading', 'ready', true], ['loading', 'failed', true],
    ['idle', 'ready', false], ['ready', 'loading', false], ['failed', 'loading', false], ['ready', 'idle', false]]) {
    assert.equal(C.katexMove(f, to), ok, `${f} > ${to}`);
  }
});

test('maths: typeset with KaTeX; a formula that will not parse shows its source; copy gives the source',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C, doc, w } = await withKatex(t);
  const m = said(C, 'So $\\Delta v = \\omega L$ holds, but $\\frac{1}{$ does not, and $$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$ always.');
  assert.equal(C.mathState.load, 'ready');
  const [ok, bad, disp] = [...m.querySelectorAll('.md-math')];
  assert.ok(ok.classList.contains('typeset') && ok.querySelector('.katex'), 'typeset');
  assert.ok(disp.querySelector('.katex-display'), 'display maths is a display');
  assert.ok(bad.classList.contains('bad'));
  assert.equal(bad.textContent, '$\\frac{1}{$', 'the source, as typed');
  assert.equal(m.querySelector('.katex-error'), null, 'no error box');
  // trust is off: no links, no HTML, from inside a formula
  const evil = said(C, 'see $\\href{javascript:alert(1)}{x}$ and $\\htmlId{a}{b}$');
  assert.equal(evil.querySelector('a'), null);
  assert.equal(evil.querySelector('[id="a"]'), null);
  // the message's copy button copies its source
  const copied = [];
  w.ClipboardItem = class { constructor(items) { this.items = items; } };
  w.Blob = class { constructor(parts) { this.text = String(parts[0]); } };
  Object.defineProperty(w.navigator, 'clipboard', { configurable: true,
    value: { write: items => { copied.push(items[0].items); return Promise.resolve(); }, writeText: () => Promise.resolve() } });
  m.querySelector('.msg-copy').click();
  await new Promise(r => setTimeout(r, 5));
  assert.doesNotMatch(copied[0]['text/html'].text, /katex/, 'the rich flavour has the formulas as typed');
  assert.match(copied[0]['text/html'].text, /\$\\Delta v = \\omega L\$/);
  assert.equal(copied[0]['text/plain'].text, 'So $\\Delta v = \\omega L$ holds, but $\\frac{1}{$ does not, and $$\\sum_{i=1}^n i = \\frac{n(n+1)}{2}$$ always.');
  // a selection across a formula copies the formula as typed
  const range = doc.createRange();
  range.selectNodeContents(m.querySelector('.body p'));
  const sel = w.getSelection(); sel.removeAllRanges(); sel.addRange(range);
  const data = {};
  const ev = new w.Event('copy', { bubbles: true, cancelable: true });
  ev.clipboardData = { setData: (k, v) => { data[k] = v; } };
  doc.dispatchEvent(ev);
  assert.match(data['text/plain'], /So \$\\Delta v = \\omega L\$ holds/);
  assert.doesNotMatch(data['text/plain'], /Δ/);
});

test('maths while streaming: an open formula is plain text until it closes; history is typeset in one go, untyped',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await withKatex(t);
  C.setTyping('instant');
  const delta = (text, at) => C.handle({ type: 'stream', kind: 'text_delta', model: 'codex', stream_id: 'm1', text, at });
  delta('The period is $T = 2\\pi', 0);
  const msg = C.els.transcript.querySelector('.msg.codex');
  assert.equal(msg.querySelectorAll('.md-math').length, 0, 'unfinished: plain text');
  assert.match(msg.querySelector('.body').textContent, /The period is \$T = 2\\pi/);
  delta('\\sqrt{L/g}$ for small swings.', 24);
  const f = msg.querySelector('.md-math');
  assert.ok(f && f.classList.contains('typeset'), 'closed: typeset');
  assert.equal(f.getAttribute('data-tex'), 'T = 2\\pi\\sqrt{L/g}');
  assert.match(msg.querySelector('.body').textContent, /for small swings\./);
  C.handle({ type: 'room', speaker: 'codex', stream_id: 'm1', text: 'The period is $T = 2\\pi\\sqrt{L/g}$ for small swings.' });
  assert.equal(msg.querySelector('.md-math').getAttribute('data-tex'), 'T = 2\\pi\\sqrt{L/g}');
  // history: held, drawn at once, never typed
  const sock = C.conn.sock;
  sock.onopen();
  const evs = [{ type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'E', chat: 's' }];
  for (let i = 1; i <= 40; i++) evs.push({ type: 'room', speaker: i % 2 ? 'claude' : 'codex', text: `step ${i}: $x_${i} = ${i}^2$`, seq: i });
  const before = C.els.transcript.querySelectorAll('.md-math').length;
  for (const ev of evs) sock.onmessage({ data: JSON.stringify(ev) });
  assert.equal(C.els.transcript.querySelectorAll('.md-math').length, before, 'nothing drawn mid-replay');
  sock.onmessage({ data: JSON.stringify({ type: 'replay_done', replay: 'full', head: 40, epoch: 'E' }) });
  assert.equal(C.els.transcript.querySelectorAll('.md-math.typeset[data-tex^="x_"]').length, 40);
  assert.equal(C.els.transcript.querySelectorAll('.msg.streaming').length, 0);
});

// ------------------------------------------------- UI: resuming on a phone

// what a page hears, one line at a time, the way the socket delivers it
const feed = (sock, ...evs) => { for (const ev of evs) sock.onmessage({ data: JSON.stringify(ev) }); };
// an in-memory stand-in for the device's snapshot store (IndexedDB in a browser)
function memStore() {
  const m = new Map();
  return {
    m,
    get: async sid => m.get(sid),
    put: async rec => { m.set(rec.sid, JSON.parse(JSON.stringify(rec))); },
    del: async sid => { m.delete(sid); },
    all: async () => [...m.values()],
  };
}
// layout for the reading anchor: transcript child i sits at i*perMsg
function stubRects(w, chat, transcript, geo) {
  const P = w.HTMLElement.prototype;
  const orig = P.getBoundingClientRect;
  P.getBoundingClientRect = function () {
    if (this === chat) return { top: 0, height: geo.client, bottom: geo.client, left: 0, right: 390, width: 390 };
    if (this.parentNode === transcript) {
      const i = [...transcript.children].indexOf(this);
      const top = i * geo.perMsg - geo.top;
      return { top, height: geo.perMsg, bottom: top + geo.perMsg, left: 0, right: 390, width: 390 };
    }
    return orig.call(this);
  };
}

test('history arrives held and is drawn in one go; it is never typed, and only live text is',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C, transcript } = await mkHarness(t);
  const sock = C.conn.sock;
  sock.onopen();
  feed(sock, { type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'E1', chat: 'sidA' });
  assert.equal(C.conn.mode, 'catching_up');
  feed(sock,
    { type: 'user_echo', text: 'an old question', seq: 1 },
    { type: 'stream', kind: 'text_delta', model: 'claude', stream_id: 's1', text: 'an old answer, streamed long ago', at: 0, seq: 2 },
    { type: 'room', speaker: 'claude', stream_id: 's1', text: 'an old answer, streamed long ago', seq: 3 },
    { type: 'ready', seq: 4 },
    { type: 'stream', kind: 'text_delta', model: 'codex', stream_id: 's2', text: 'still being written', at: 0, seq: 5 });
  assert.equal(transcript.children.length, 0, 'nothing is drawn while the history is still arriving');
  assert.equal(C.conn.inbox.length, 5);
  feed(sock, { type: 'replay_done', replay: 'full', head: 5, epoch: 'E1' });
  assert.equal(C.conn.mode, 'live');
  assert.equal(C.conn.inbox, null);
  assert.equal(transcript.querySelectorAll('.msg').length, 3, 'all of it at once');
  assert.equal(C.conn.lastSeq, 5);
  // the codex answer still open at the boundary is shown whole, not typed out
  const open = transcript.querySelector('.msg.codex');
  assert.match(open.textContent, /still being written/);
  assert.equal(C.state.streams['codex:s2'].shown, 'still being written'.length);
  // …and what arrives from now on is live, so it is typed as it lands
  feed(sock, { type: 'stream', kind: 'text_delta', model: 'codex', stream_id: 's2',
    text: ' — and these words are new, arriving now', at: 19, seq: 6 });
  const s = C.state.streams['codex:s2'];
  assert.equal(s.text, 'still being written — and these words are new, arriving now');
  assert.ok(s.shown < s.text.length, 'live text is revealed, not dumped');
  // an event this page already holds is not drawn twice
  feed(sock, { type: 'room', speaker: 'system', text: 'a repeat', seq: 6 });
  assert.doesNotMatch(transcript.textContent, /a repeat/);
});

test('a cursor older than the server still holds (history trimmed, same epoch): a full replay, and the page rebuilds it whole, once',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, transcript, wsUrls } = await mkHarness(t);
  let sock = C.conn.sock;
  sock.onopen();
  feed(sock, { type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'E1', chat: 'sidA' },
    { type: 'status', claude_model: 'model-a' },
    { type: 'user_echo', text: 'old question', seq: 1 }, { type: 'room', speaker: 'claude', text: 'old answer', seq: 2 },
    { type: 'ready', seq: 3 }, { type: 'replay_done', replay: 'full', head: 3, epoch: 'E1' });
  C.handle({ type: 'projects', inbox_sessions: [{ session_id: 'sidA', title: 'A', active: true }], projects: [] });
  C.conn.heardAt = Date.now() - 60000;
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.match(wsUrls[wsUrls.length - 1], /after=3&epoch=E1$/, 'the page names its cursor');
  sock = C.conn.sock; sock.onopen();
  // the server has trimmed past seq 3: same epoch, but everything it still has
  feed(sock, { type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'E1', chat: 'sidA' });
  assert.equal(C.state.transcriptMode, 'offscreen_rebuilding');
  assert.match(transcript.textContent, /old answer/, 'the screen stays up while it is rebuilt');
  const kept = [];
  for (let i = 4000; i < 4006; i++) kept.push({ type: 'room', speaker: i % 2 ? 'claude' : 'codex', text: `kept ${i}`, seq: i });
  feed(sock, { type: 'status', claude_model: 'model-a', claude_pct: 40 }, ...kept,
    { type: 'replay_done', replay: 'full', head: 4005, epoch: 'E1' });
  assert.equal(C.state.transcriptMode, 'live');
  assert.doesNotMatch(transcript.textContent, /old answer/, 'what the server no longer holds is not mixed in');
  assert.equal(transcript.querySelectorAll('.msg').length, 6, 'each kept event once');
  assert.equal(C.conn.lastSeq, 4005, 'the cursor is the server’s again');
  assert.equal(C.state.models.claude, 'model-a');
  // and the next event lands live
  feed(sock, { type: 'room', speaker: 'claude', text: 'after the rebuild', seq: 4006 });
  assert.match(transcript.textContent, /after the rebuild/);
});

test('waking after a sleep reopens naming the cursor; the screen is kept and only what is new is drawn',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, transcript, wsUrls } = await mkHarness(t);
  const sock = C.conn.sock;
  sock.onopen();
  feed(sock, { type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'E1', chat: 'sidA', heartbeat_ms: 15000 },
    { type: 'user_echo', text: 'first', seq: 1 },
    { type: 'room', speaker: 'claude', text: 'first answer', seq: 2 },
    { type: 'ready', seq: 3 },
    { type: 'replay_done', replay: 'full', head: 3, epoch: 'E1' });
  C.handle({ type: 'projects', inbox_sessions: [{ session_id: 'sidA', title: 'A', active: true }], projects: [] });
  // a live answer had begun before the phone slept
  feed(sock, { type: 'user_echo', text: 'second', seq: 4 },
    { type: 'stream', kind: 'text_delta', model: 'claude', stream_id: 's9', text: 'Half ', at: 0, seq: 5 });
  const before = [...transcript.children];
  // the phone sleeps: the socket says nothing for a minute
  C.conn.heardAt = Date.now() - 60000;
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.equal(wsUrls.length, 2);
  assert.match(wsUrls[1], /\/ws\?chat=sidA&after=5&epoch=E1$/, 'the reopen names what the page holds');
  assert.equal(C.state.transcriptMode, 'topping_up');
  assert.deepEqual([...transcript.children], before, 'nothing on screen was cleared or rebuilt');
  const again = C.conn.sock;
  again.onopen();
  // the server tops it up: the run the page half-saw comes again whole (at 0)
  feed(again, { type: 'hello', bridge_id: 'b1', replay: 'delta', epoch: 'E1', chat: 'sidA' },
    { type: 'stream', kind: 'text_delta', model: 'claude', stream_id: 's9', text: 'Half done, then finished.', at: 0, seq: 7 },
    { type: 'room', speaker: 'claude', stream_id: 's9', text: 'Half done, then finished.', seq: 8 },
    { type: 'ready', seq: 9 });
  assert.deepEqual([...transcript.children], before, 'held until the boundary');
  feed(again, { type: 'replay_done', replay: 'delta', head: 9, epoch: 'E1' });
  assert.equal(C.state.transcriptMode, 'live');
  const claude = [...transcript.querySelectorAll('.msg.claude')];
  assert.equal(claude.length, 2, 'the half-seen answer is the same message, not a second one');
  assert.equal(claude[1].querySelector('.body').textContent, 'Half done, then finished.', 'and its words are not doubled');
  assert.equal(claude[1], before[before.length - 1], 'the very element that was on screen');
  assert.equal(transcript.querySelectorAll('.msg.streaming').length, 0);
  // a server that cannot top it up (another epoch) rebuilds out of sight
  C.conn.heardAt = Date.now() - 60000;
  doc.dispatchEvent(new w.Event('visibilitychange'));
  const third = C.conn.sock;
  third.onopen();
  feed(third, { type: 'hello', bridge_id: 'b7', replay: 'full', epoch: 'E2', chat: 'sidA' });
  assert.equal(C.state.transcriptMode, 'offscreen_rebuilding', 'a rebuild of the chat on screen, named as such');
  assert.match(transcript.textContent, /Half done, then finished/, 'the old screen stays up meanwhile');
  feed(third, { type: 'user_echo', text: 'first', seq: 1 }, { type: 'room', speaker: 'claude', text: 'first answer', seq: 2 },
    { type: 'replay_done', replay: 'full', head: 2, epoch: 'E2' });
  assert.equal(C.state.transcriptMode, 'live');
  assert.equal(transcript.querySelectorAll('.msg').length, 2);
  assert.equal(C.conn.epoch, 'E2');
});

test('a switch shows nothing of the last chat: header, models, context, the live turn and the words are reset before the next is painted',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, transcript, wsUrls } = await mkHarness(t);
  const list = active => ({ type: 'projects', inbox_session_count: 2, projects: [], inbox_sessions: [
    { session_id: 'sidA', title: 'Chat A', updated_at: new Date().toISOString(), active: active === 'sidA' },
    { session_id: 'sidB', title: 'Chat B', updated_at: new Date().toISOString(), active: active === 'sidB' }] });
  const stA = { type: 'status', title: 'Chat A', claude_model: 'model-a', codex_model: 'codex-a', claude_pct: 61, codex_pct: 7 };
  const stB = { type: 'status', title: 'Chat B', claude_model: 'model-b', codex_model: 'codex-b', claude_pct: 12, codex_pct: 3 };
  let sock = C.conn.sock;
  sock.onopen();
  feed(sock, { type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'EA', chat: 'sidA' }, stA,
    { type: 'user_echo', text: 'words of A', seq: 1 }, { type: 'room', speaker: 'claude', text: 'answer of A', seq: 2 },
    { type: 'ready', seq: 3 }, { type: 'replay_done', replay: 'full', head: 3, epoch: 'EA' });
  C.handle(list('sidA'));
  assert.equal(C.state.models.claude, 'model-a');
  // first visit to B: nothing cached, so the screen is empty until B lands
  C.switchTo('sidB');
  assert.equal(transcript.textContent.includes('words of A'), false);
  assert.equal(C.state.models.claude, null, 'A’s model is not shown under B');
  assert.equal(doc.getElementById('st-ctx').textContent, '', 'nor A’s context');
  assert.notEqual(doc.getElementById('st-title').textContent, 'Chat A', 'nor A’s title');
  sock = C.conn.sock; sock.onopen();
  feed(sock, { type: 'hello', bridge_id: 'b2', replay: 'full', epoch: 'EB', chat: 'sidB' }, stB,
    { type: 'user_echo', text: 'words of B', seq: 1 }, { type: 'ready', seq: 2 },
    { type: 'replay_done', replay: 'full', head: 2, epoch: 'EB' });
  C.handle(list('sidB'));
  assert.equal(C.state.models.claude, 'model-b');
  // back to A, which has a cached paint and a cursor: a top-up
  C.switchTo('sidA');
  assert.match(wsUrls[wsUrls.length - 1], /chat=sidA&after=3&epoch=EA$/);
  assert.match(transcript.textContent, /words of A/);
  assert.doesNotMatch(transcript.textContent, /words of B/);
  assert.equal(C.state.models.claude, null, 'B’s model is not shown under A');
  assert.equal(doc.getElementById('st-ctx').textContent, '');
  assert.equal(doc.getElementById('st-title').textContent, 'Chat A', 'the title is the target’s, from the list');
  // the server's top-up brings no new events, only A's pinned status
  sock = C.conn.sock; sock.onopen();
  feed(sock, { type: 'hello', bridge_id: 'b1', replay: 'delta', epoch: 'EA', chat: 'sidA' }, stA,
    { type: 'replay_done', replay: 'delta', head: 3, epoch: 'EA' });
  C.handle(list('sidA'));
  assert.equal(C.state.models.claude, 'model-a', 'A’s settings are back');
  assert.match(doc.getElementById('st-ctx').textContent, /61%/);
  // A is mid-turn when the reader leaves for B
  feed(sock, { type: 'user_echo', text: 'one more', seq: 4 },
    { type: 'stream', kind: 'text_delta', model: 'claude', stream_id: 'z1', text: 'half an answer', at: 0, seq: 5 });
  assert.equal(doc.getElementById('stop').hidden, false);
  C.switchTo('sidB');
  assert.equal(doc.getElementById('stop').hidden, true, 'no Stop for a turn that is not B’s');
  assert.deepEqual({ ...C.state.streams }, {});
  assert.equal(C.state.roomTurn, 'idle');
  assert.equal(transcript.querySelector('.msg.streaming'), null);
  assert.doesNotMatch(transcript.textContent, /half an answer|words of A/);
  assert.match(transcript.textContent, /words of B/);
});

test('a paint put back from the device answers every card control: notice, choice, permission, lasso',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  // the cards, drawn live on one page…
  const one = await mkHarness(t);
  one.C.handle({ type: 'replay_done' });
  one.C.handle({ type: 'completion_context', global: [], scoped: { '/model @claude ': ['claude-fable-5', 'claude-opus-4-8'] } });
  one.C.handle({ type: 'status', claude_model: 'claude-fable-5', codex_model: 'gpt-5.6-sol' });
  one.C.handle({ type: 'user_echo', text: '@claude look at the rig log' });
  one.C.handle({ type: 'room', speaker: 'claude', text: 'insufficient credits — out of credits' });
  one.C.handle({ type: 'lasso', query: 'rig', source: 'companion', results: [{ id: 'r1', title: 'Rig notes', kind: 'page', hit: 'latch' }, { id: 'r2', title: 'Spool', kind: 'paper', hit: 'x' }] });
  one.C.handle({ type: 'choice_request', request_id: 'q7', prompt: 'Which rig?', options: ['North rig', 'South rig'] });
  const html = one.transcript.innerHTML;
  // …and put back, as plain HTML, by a cold start from the device
  const store = memStore();
  store.m.set('sidR', { v: 1, sid: 'sidR', html, epoch: 'E1', seq: 9, lastUser: '@claude look at the rig log', at: Date.now() });
  const two = await mkHarness(t, {
    url: 'http://localhost/#/chat/sidR',
    before: w => { w.councilDeviceStore = store; w.localStorage.setItem('council-device', JSON.stringify({ v: 1, sid: 'sidR', snap: true })); },
  });
  await new Promise(r => setTimeout(r, 10));
  assert.ok(two.transcript.querySelector('.msg.notice.exhaust'), 'painted from the device');
  two.C.handle({ type: 'completion_context', global: [], scoped: { '/model @claude ': ['claude-fable-5', 'claude-opus-4-8'] } });
  const $ = q => two.transcript.querySelector(q);
  const sent = () => two.posts.filter(p => p.url === '/input').map(p => p.body.text);
  const tick = () => new Promise(r => setTimeout(r, 5));
  two.C.handle({ type: 'hello', bridge_id: 'b9' });
  // the out-of-credits notice: switch the model, retry with the other, dismiss
  const sel = $('.msg.notice.exhaust .ms-select');
  sel.value = 'claude-opus-4-8';
  sel.dispatchEvent(new two.w.Event('change', { bubbles: true }));
  $('.msg.notice.exhaust .notice-retry').click();
  await tick();
  assert.deepEqual(sent().slice(0, 2), ['/model @claude claude-opus-4-8', '@codex look at the rig log']);
  $('.msg.notice.exhaust .notice-x').click();
  assert.equal($('.msg.notice.exhaust'), null, 'dismissed');
  // the lasso offer
  $('.msg.card.lasso button[data-n="2"]').click();
  await tick();
  assert.equal(sent()[2], '/lasso attach 2');
  assert.equal($('.msg.card.lasso button[data-n="2"]').disabled, true);
  $('.msg.card.lasso [data-act="lasso-no"]').click();
  assert.ok($('.msg.card.lasso').classList.contains('answered'));
  // the choice: answered by its own request id
  $('.msg.card.choice button[data-i="1"]').click();
  await tick();
  assert.deepEqual(two.posts.find(p => p.url === '/choice').body.request_id, 'q7');
  assert.equal(two.posts.find(p => p.url === '/choice').body.index, 1);
  assert.match($('.msg.card.choice').textContent, /you picked: South rig/);
  // a permission card, put back the same way
  one.C.handle({ type: 'permission_request', request_id: 'p3', model: 'codex', path: '/made/up.md', reason: 'a draft' });
  const perm = one.transcript.querySelector('.msg.card.perm').outerHTML;
  two.transcript.insertAdjacentHTML('beforeend', perm);
  $('.msg.card.perm .deny').click();
  await tick();
  assert.deepEqual(two.posts.find(p => p.url === '/permission').body, { allow: false, request_id: 'p3', bridge: 'b9' });
});

test('the page starts in one named boot mode: the device read, then the stream; a paint that comes too late is refused',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  // a store that never answers: the timeout moves the page on by itself
  let answer;
  const slow = { get: () => new Promise(r => { answer = r; }), put: async () => { }, del: async () => { }, all: async () => [] };
  const h = await mkHarness(t, {
    url: 'http://localhost/#/chat/sidS',
    before: w => { w.councilDeviceStore = slow; w.localStorage.setItem('council-device', JSON.stringify({ v: 1, sid: 'sidS', snap: true })); },
  });
  assert.deepEqual([...h.C.BOOT_MODES], ['reading_device', 'streaming']);
  assert.equal(h.C.bootMove('reading_device', 'streaming'), true);
  for (const [a, b] of [['streaming', 'reading_device'], ['streaming', 'streaming'], ['reading_device', 'reading_device'], ['reading_device', 'nope']])
    assert.equal(h.C.bootMove(a, b), false, `${a} > ${b}`);
  assert.equal(h.C.bootMode(), 'reading_device');
  assert.equal(h.wsUrls.length, 0, 'nothing asked of the server while the device is read');
  await new Promise(r => setTimeout(r, 450));
  assert.equal(h.C.bootMode(), 'streaming', 'a slow device is no reason to sit blank');
  assert.equal(h.wsUrls.length, 1);
  // the device answers after all: too late, not drawn, and no second stream
  answer({ v: 1, sid: 'sidS', html: '<div class="msg">late paint</div>', epoch: 'E', seq: 3 });
  await new Promise(r => setTimeout(r, 10));
  assert.doesNotMatch(h.transcript.textContent, /late paint/);
  assert.equal(h.C.setBootMode('streaming'), false, 'the second ask is refused');
  assert.equal(h.wsUrls.length, 1);
});

test('the device remembers the open chat and the reading place; a cold start paints it at once and asks only for what is new',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const store = memStore();
  const tick = (ms = 10) => new Promise(r => setTimeout(r, ms));
  // ---- the first visit: read a long chat, stop half way down, leave
  const one = await mkHarness(t, { before: w => { w.councilDeviceStore = store; } });
  stubRects(one.w, one.chat, one.transcript, one.geo);
  const s1 = one.C.conn.sock;
  s1.onopen();
  const evs = [];
  for (let i = 1; i <= 12; i++) evs.push(i % 2 ? { type: 'user_echo', text: `question ${i}`, seq: i } : { type: 'room', speaker: 'codex', text: `answer ${i}`, seq: i });
  feed(s1, { type: 'hello', bridge_id: 'b1', replay: 'full', epoch: 'E1', chat: 'sidA' }, ...evs,
    { type: 'ready', seq: 13 }, { type: 'replay_done', replay: 'full', head: 13, epoch: 'E1' });
  one.C.handle({ type: 'projects', inbox_sessions: [{ session_id: 'sidA', title: 'A', active: true }], projects: [] });
  one.geo.top = 650;   // reading message 3, 50px in
  assert.deepEqual({ ...one.C.readingAnchor(), h: 'x' }, { i: 3, off: 50, h: 'x', n: 12 });
  one.doc.dispatchEvent(new one.w.Event('visibilitychange'));   // happy-dom's document is never hidden: persist directly too
  one.C.persistNow();
  await tick();
  const memo = one.C.readMemo();
  assert.equal(memo.sid, 'sidA');
  assert.equal(memo.v, 1, 'the memo is versioned');
  assert.equal(memo.snap, true);
  assert.equal(memo.read.i, 3);
  const rec = store.m.get('sidA');
  assert.ok(rec && rec.v === 1 && rec.epoch === 'E1' && rec.seq === 13, 'the snapshot keeps the cursor it was drawn to');
  assert.match(rec.html, /answer 12/);
  const memoJson = one.w.localStorage.getItem('council-device');

  // ---- the home-screen app is started cold, from its old start URL
  const two = await mkHarness(t, {
    url: 'http://localhost/#/chat/old00001',
    before: w => {
      w.councilDeviceStore = store;
      w.localStorage.setItem('council-device', memoJson);
      const mm = w.matchMedia.bind(w);
      w.matchMedia = q => (q === '(display-mode: standalone)' ? { matches: true, addEventListener() { } } : mm(q));
    },
  });
  stubRects(two.w, two.chat, two.transcript, two.geo);
  await tick();
  assert.equal(two.C.bootChat(), 'sidA', 'the app opens the chat that was open, not its start URL');
  assert.equal(two.transcript.querySelectorAll('.msg').length, 12, 'drawn from the device before the server has said a word');
  assert.equal(two.geo.top, 650, 'at the place the reader was');
  assert.equal(two.wsUrls.length, 1);
  assert.match(two.wsUrls[0], /\/ws\?chat=sidA&after=13&epoch=E1$/, 'and the server is asked only for what is new');
  assert.equal(two.C.state.transcriptMode, 'topping_up');
  const s2 = two.C.conn.sock;
  s2.onopen();
  feed(s2, { type: 'hello', bridge_id: 'b1', replay: 'delta', epoch: 'E1', chat: 'sidA' },
    { type: 'room', speaker: 'claude', text: 'something said while the phone was in a pocket', seq: 14 },
    { type: 'replay_done', replay: 'delta', head: 14, epoch: 'E1' });
  assert.equal(two.transcript.querySelectorAll('.msg').length, 13);
  assert.equal(two.geo.top, 650, 'the new message does not move the reader');
  assert.equal(two.doc.getElementById('jump').hasAttribute('hidden'), false, 'the way down is offered');

  // ---- in a browser tab, a link names the chat and wins over the memo
  const three = await mkHarness(t, {
    url: 'http://localhost/#/chat/link0001',
    before: w => { w.councilDeviceStore = store; w.localStorage.setItem('council-device', memoJson); },
  });
  await tick();
  assert.equal(three.C.bootChat(), 'link0001');
  assert.match(three.wsUrls[0], /\/ws\?chat=link0001$/);
  assert.equal(three.transcript.children.length, 0, 'another chat is not painted from this one');
});

test('what the device keeps is versioned and bounded; an unreadable record is ignored, not trusted',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const store = memStore();
  store.m.set('sidZ', { v: 99, sid: 'sidZ', html: '<div class="msg">from the future</div>', epoch: 'E', seq: 4 });
  const h = await mkHarness(t, {
    url: 'http://localhost/#/chat/sidZ',
    before: w => {
      w.councilDeviceStore = store;
      w.localStorage.setItem('council-device', JSON.stringify({ v: 0, sid: 'sidQ', snap: true }));
    },
  });
  await new Promise(r => setTimeout(r, 10));
  assert.equal(h.C.readMemo(), null, 'a memo of another version is not read');
  assert.equal(h.C.bootChat(), 'sidZ');
  assert.equal(await h.C.loadSnap('sidZ'), null, 'nor a snapshot of another version');
  h.w.localStorage.setItem('council-device', '{not json');
  assert.equal(h.C.readMemo(), null, 'nor garbage');
  // at most six chats are kept, the newest
  for (let i = 0; i < 9; i++) {
    await h.C.saveSnap({ sid: `chat${i}`, html: '<div></div>', epoch: 'E', seq: 1 });
    await new Promise(r => setTimeout(r, 2));
  }
  assert.deepEqual([...store.m.keys()].sort(), ['chat3', 'chat4', 'chat5', 'chat6', 'chat7', 'chat8']);
  // and none bigger than the cap
  assert.equal(await h.C.saveSnap({ sid: 'huge', html: 'x'.repeat(3 * 1024 * 1024 + 1), epoch: 'E', seq: 1 }), false);
  assert.equal(store.m.has('huge'), false);
  // a chat the server says is gone is forgotten
  h.C.writeMemo({ sid: 'chat8', snap: true });
  h.C.handle({ type: 'route_error', error: 'chat not found' });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(store.m.has('sidZ'), false, 'the refused chat leaves the device');
});

test('the connection modes: catching_up is named, entered by a hello, and refuses an illegal move',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await mkHarness(t);
  assert.deepEqual([...C.CONN_MODES], ['connecting', 'live', 'catching_up', 'retrying']);
  C.conn.sock.onopen();
  assert.equal(C.setConnMode('catching_up'), true);
  assert.equal(C.setConnMode('catching_up'), false, 'no move to where it is');
  assert.equal(C.setConnMode('retrying'), true);
  assert.equal(C.conn.inbox, null, 'leaving it drops what was held');
  assert.equal(C.setConnMode('catching_up'), false, 'a dropped stream cannot be catching up');
  assert.equal(C.setConnMode('connecting'), true);
});

// ------------------------------------------------- UI: the verification badge

// When the room converges the controller runs ONE more turn: the bot that did
// NOT write the last claim is handed the claims and the sources and not the
// discussion, and its reply opens with `[verification — …]`. That line is the
// badge — the only thing that tells a reader this turn is a CHECK rather than
// another opinion, which is the entire reason for spending the turn.
test('a converged room\'s check is badged, and the marker never shows as words',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, transcript } = await mkHarness(t);
  C.handle({ type: 'hello' });
  C.handle({ type: 'room', speaker: 'claude', text: 'the deployment bound is 12 kN.' });
  C.handle({
    type: 'room', speaker: 'codex',
    text: '[verification — checked against the sources, not the discussion]\n'
      + 'Confirmed: the table gives 12 kN.',
  });
  const msgs = [...transcript.querySelectorAll('.msg.claude, .msg.codex')];
  assert.equal(msgs.length, 2);
  const [claim, check] = msgs;
  assert.equal(claim.querySelector('.vbadge'), null, 'an ordinary bot turn is not badged');
  assert.equal(claim.classList.contains('verified'), false);
  const badge = check.querySelector('.who .vbadge');
  assert.ok(badge, 'the check gets a badge in its header');
  assert.equal(badge.textContent, 'verification');
  assert.match(badge.getAttribute('title'), /not the discussion/,
    'the tooltip says what makes it a check');
  assert.ok(check.classList.contains('verified'));
  // the marker is machinery: it comes off the words, like every other lifted
  // line in this product
  assert.equal(/\[verification/.test(check.querySelector('.body').textContent), false);
  assert.match(check.querySelector('.body').textContent, /Confirmed: the table gives 12 kN\./);
});

test('the badge survives a streamed answer, and only the FIRST line is the marker',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C, transcript } = await mkHarness(t);
  C.handle({ type: 'hello' });
  // streamed in pieces: the first paint has no text in it at all, which is why
  // the badge is decided in paint() and not when the bubble is created
  C.handle({ type: 'stream', kind: 'text_delta', model: 'codex', stream_id: '1', text: '[verification — ' });
  C.handle({ type: 'stream', kind: 'text_delta', model: 'codex', stream_id: '1',
    text: 'checked]\nContradicted: p.4 says 9 kN.' });
  C.handle({ type: 'room', speaker: 'codex', stream_id: '1',
    text: '[verification — checked]\nContradicted: p.4 says 9 kN.' });
  const el = transcript.querySelector('.msg.codex');
  assert.ok(el.querySelector('.vbadge'), 'the finalized message is badged');
  assert.equal(el.querySelectorAll('.vbadge').length, 1, 'and badged exactly once');
  assert.match(el.querySelector('.body').textContent, /Contradicted: p\.4 says 9 kN\./);
  // a bot TALKING about the marker mid-reply is not being one
  C.handle({ type: 'room', speaker: 'claude',
    text: 'I would expect a line reading\n[verification — checked]\nhere.' });
  const talker = [...transcript.querySelectorAll('.msg.claude')].pop();
  assert.equal(talker.querySelector('.vbadge'), null);
});

// ------------------------------------------------- UI: the pill row

// The council routes by tag, and until now the box said nothing about which
// one the next sentence would carry — nor remembered the last one, so a reader
// talking to one bot had to retype "@claude" every single turn.
test('lasso: the card offers, the click attaches, the strip says what is carried',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const sent = posts.length;   // whatever booting already posted

  // ---- the card is OFFERS ----
  // `/lasso <words>` runs in the controller; the browser only draws what it
  // found. Nothing here attaches anything — every button sends the same
  // `/lasso attach <n>` a person could type, so there is no private door.
  C.handle({ type: 'lasso', query: 'tether release', source: 'companion', results: [
    { kind: 'chat', id: 's1', title: 'Tether release timing',
      hit: 'claude: the libration angle has to be through zero' },
    { kind: 'page', id: 'abc', title: 'A spinning tether', hit: 'released early' },
  ] });
  const card = doc.querySelector('.msg.card.lasso');
  assert.ok(card, 'a card, in the transcript');
  assert.match(card.textContent, /2 matches for “tether release”/);
  assert.match(card.textContent, /Tether release timing/);
  assert.match(card.textContent, /libration angle has to be through zero/);
  assert.equal(card.querySelectorAll('.lassorow').length, 2, 'one row per match');
  assert.match(card.querySelector('.lassokind').textContent, /chat/);
  assert.ok(card.querySelector('[data-n="all"]'), 'and an attach-all');
  assert.equal(posts.length, sent, 'a card sends nothing by itself');

  // ---- one click attaches one thing, through the ordinary command ----
  card.querySelector('.lassorow button[data-n]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts[posts.length - 1],
    { url: '/input', body: { bridge: 'b1', text: '/lasso attach 1', attachments: [] } });
  assert.equal(card.querySelector('.lassorow button[data-n]').disabled, true,
    'and the button it came from cannot be pressed twice');

  // ---- the strip is STATE, and it is not the card ----
  assert.equal(doc.getElementById('lasso-strip').hasAttribute('hidden'), true,
    'nothing is carried until the controller says so');
  C.handle({ type: 'lasso', attachments: [
    { kind: 'chat', title: 'Tether release timing',
      path: '/w/.botference/lasso/s1/chat-tether.md', summary: 'A council chat.' },
  ] });
  const strip = doc.getElementById('lasso-strip');
  assert.equal(strip.hasAttribute('hidden'), false);
  assert.equal(strip.querySelectorAll('.lassochip').length, 1);
  assert.match(strip.textContent, /Tether release timing/);
  assert.equal(doc.querySelectorAll('.msg.card.lasso').length, 1,
    'the standing list is not a second card');

  // ---- and the ✕ takes it off, through the ordinary command ----
  strip.querySelector('button[data-lasso-x]').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts[posts.length - 1],
    { url: '/input', body: { bridge: 'b1', text: '/lasso detach 1', attachments: [] } });
  C.handle({ type: 'lasso', attachments: [] });
  assert.equal(strip.hasAttribute('hidden'), true, 'the strip goes with the last chip');

  // ---- a search with nothing in it says so, and says how far it looked ----
  C.handle({ type: 'lasso', query: 'quasars', source: 'local', results: [] });
  const empty = [...doc.querySelectorAll('.msg.card.lasso')].pop();
  assert.match(empty.textContent, /nothing of yours matches “quasars”/);
  assert.match(empty.textContent, /companion is not running/);
  assert.equal(empty.querySelectorAll('.lassorow').length, 0);
});

test('composer pill row: the address is drawn, remembered, and prefixed on send',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const row = doc.getElementById('route-row');
  const pills = () => [...row.querySelectorAll('.rpill')];
  const lit = () => pills().filter(b => b.classList.contains('on')).map(b => b.dataset.route).join(',');
  const input = doc.getElementById('input');
  const type = v => { input.value = v; input.dispatchEvent(new doc.defaultView.Event('input')); };
  const send = async () => {
    input.dispatchEvent(new doc.defaultView.KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
    await new Promise(r => setTimeout(r, 10));
    return posts[posts.length - 1];
  };

  // the row: the live roster, plus the room
  assert.ok(row, 'the row is in the composer');
  assert.equal(pills().length, 3, 'one pill per bot, plus All');
  assert.deepEqual(pills().map(b => b.dataset.route), ['claude', 'codex', 'all']);
  assert.deepEqual(pills().map(b => b.textContent), ['Claude', 'Codex', 'All']);
  assert.equal(lit(), 'all', 'with nothing said yet, the room is the default');

  // the room's default comes from the status snapshot, not from a guess
  C.handle({ type: 'status', route: '@claude' });
  assert.equal(lit(), 'claude', 'the lit pill is the route /status reports');
  C.handle({ type: 'status', route: '@all' });
  assert.equal(lit(), 'all');

  // a tag typed into the box is the sentence about to be sent, and lights live
  type('@codex what about the mass budget?');
  assert.equal(lit(), 'codex', 'a typed tag lights that bot at once');
  assert.equal(pills().filter(b => b.getAttribute('aria-pressed') === 'true').length, 1);
  type('');
  assert.equal(lit(), 'all', 'clearing it hands the row back to the chat');

  // clicking a pill types NOTHING; the tag is added on send instead
  type('and the second half?');
  row.querySelector('.rpill[data-route="claude"]').click();
  assert.equal(lit(), 'claude', 'the click aims the next message');
  assert.equal(input.value, 'and the second half?', 'and leaves the draft alone');
  let p = await send();
  assert.equal(p.url, '/input');
  assert.equal(p.body.text, '@claude and the second half?', 'the tag is prefixed for the controller');

  // THE MEMORY. The controller echoes the turn back; the next untagged message
  // goes to the same bot without the reader retyping anything.
  C.handle({ type: 'user_echo', text: '@claude and the second half?' });
  assert.equal(lit(), 'claude', 'the chat is still talking to claude');
  type('in kilos, please');
  p = await send();
  assert.equal(p.body.text, '@claude in kilos, please', 'the untagged follow-up carries the address');

  // a new tag re-aims it; a bot answering does not
  C.handle({ type: 'user_echo', text: '@codex your turn on this' });
  assert.equal(lit(), 'codex', 'the last word the reader wrote is the address');
  C.handle({ type: 'room', speaker: 'claude', text: 'over to you, @claude' });
  assert.equal(lit(), 'codex', 'a bot writing a tag is narration, not the reader');

  // a message that IS the room's default needs no tag: the controller does
  // that by itself, and the reader's words stay their own
  row.querySelector('.rpill[data-route="all"]').click();
  type('what do you both think?');
  p = await send();
  assert.equal(p.body.text, 'what do you both think?', 'no tag where the room is already the default');
  C.handle({ type: 'user_echo', text: 'what do you both think?' });
  assert.equal(lit(), 'all', 'an untagged turn is the room\'s, and the row says so');

  // slash commands are control traffic and are never rewritten
  row.querySelector('.rpill[data-route="codex"]').click();
  type('/status');
  p = await send();
  assert.equal(p.body.text, '/status', 'a command is never given a tag');
});

test('composer pill row: the memory is per chat, and survives a reload',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const row = doc.getElementById('route-row');
  const lit = () => [...row.querySelectorAll('.rpill.on')].map(b => b.dataset.route).join(',');
  const projects = active => ({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
    projects: [{
      id: 'p1', title: 'P', active: true, session_count: 2,
      sessions: [
        { session_id: 'aaa11111', title: 'One', updated_at: '2026-01-02T00:00:00Z', active: active === 'aaa11111' },
        { session_id: 'bbb22222', title: 'Two', updated_at: '2026-01-01T00:00:00Z', active: active === 'bbb22222' },
      ],
    }],
  });
  C.handle(projects('aaa11111'));
  C.handle({ type: 'user_echo', text: '@codex only you, in this chat' });
  row.querySelector('.rpill[data-route="claude"]').click();
  assert.equal(lit(), 'claude', 'this chat has been aimed at claude');

  // switching chats takes neither the click nor the memory with it
  C.switchTo('bbb22222');
  assert.equal(lit(), 'all', 'a different chat starts at the room again');
  C.handle({ type: 'hello', bridge_id: 'b2' });
  C.handle(projects('bbb22222'));

  // …and the RELOAD case: a fresh page whose only knowledge of the chat is the
  // replay it is handed. The memory is derived from that, not stored anywhere.
  const fresh = await mkHarness(t);
  fresh.C.handle({ type: 'hello', bridge_id: 'b1' });
  fresh.C.handle({ type: 'user_echo', text: '@codex the replayed question' });
  fresh.C.handle({ type: 'room', speaker: 'codex', text: 'the replayed answer' });
  fresh.C.handle({ type: 'replay_done' });
  const litFresh = () => [...fresh.doc.getElementById('route-row').querySelectorAll('.rpill.on')]
    .map(b => b.dataset.route).join(',');
  assert.equal(litFresh(), 'codex', 'a reload reads who the chat was talking to out of the replay');
  const input = fresh.doc.getElementById('input');
  input.value = 'and one more thing';
  input.dispatchEvent(new fresh.doc.defaultView.Event('input'));
  input.dispatchEvent(new fresh.doc.defaultView.KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
  await new Promise(r => setTimeout(r, 10));
  assert.equal(fresh.posts[fresh.posts.length - 1].body.text, '@codex and one more thing',
    'and the first message after a reload still reaches them');
});

test('the transcript pane has one named mode, moved only by the legal moves (pure rule + walk through a switch)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await mkHarness(t);
  const M = C.transcriptMove;
  assert.deepEqual([...C.TRANSCRIPT_MODES], ['live', 'catching_up', 'redrawing',
    'offscreen_catching_up', 'offscreen_rebuilding', 'offscreen_redrawing', 'offscreen_waiting', 'topping_up']);
  // a rebuild of the chat on screen is its own mode (not a flag beside a
  // switch's catch-up): entered only with a fresh pane, ended like a catch-up
  for (const from of ['live', 'catching_up', 'redrawing', 'topping_up', 'offscreen_waiting'])
    assert.equal(M(from, 'offscreen_rebuilding', true), true, `${from} > offscreen_rebuilding`);
  for (const [from, to, pane] of [['live', 'offscreen_rebuilding', false], ['offscreen_catching_up', 'offscreen_rebuilding', true],
    ['offscreen_rebuilding', 'offscreen_rebuilding', true], ['offscreen_rebuilding', 'live', false]])
    assert.equal(M(from, to, pane), false, `${from} > ${to}`);
  assert.equal(M('offscreen_rebuilding', 'offscreen_waiting', false), true);
  assert.equal(M('offscreen_rebuilding', 'catching_up', false), true, 'swapped in');
  // the pure rule: legal moves…
  for (const [from, to, pane] of [
    ['catching_up', 'live', false], ['redrawing', 'live', false], ['live', 'redrawing', false],
    ['offscreen_catching_up', 'offscreen_waiting', false], ['offscreen_waiting', 'live', false],
    ['offscreen_catching_up', 'catching_up', false], ['offscreen_redrawing', 'redrawing', false],
    ['live', 'catching_up', false], ['offscreen_waiting', 'catching_up', false],
    ['live', 'offscreen_catching_up', true], ['catching_up', 'offscreen_catching_up', true],
    ['offscreen_waiting', 'offscreen_redrawing', true], ['offscreen_waiting', 'offscreen_redrawing', false],
    // a reconnect that names what the screen holds, from anywhere; it ends at
    // replay_done, or meets a reset of the chat
    ['live', 'topping_up', false], ['offscreen_catching_up', 'topping_up', false],
    ['topping_up', 'live', false], ['topping_up', 'redrawing', false],
    ['topping_up', 'offscreen_catching_up', true],
  ]) assert.equal(M(from, to, pane), true, `${from} > ${to}${pane ? ' (new hidden pane)' : ''}`);
  // …and refused ones: into a hidden build without a hidden pane, out of one
  // with a pane, a redraw that skips the server's catch-up, unknown names
  for (const [from, to, pane] of [
    ['live', 'offscreen_catching_up', false], ['live', 'offscreen_redrawing', false],
    ['offscreen_waiting', 'live', true], ['catching_up', 'redrawing', false],
    ['live', 'offscreen_waiting', false], ['redrawing', 'offscreen_waiting', false],
    ['catching_up', 'offscreen_redrawing', true], ['live', 'live', false],
    ['live', 'replaying', false], ['bogus', 'live', false],
    ['topping_up', 'topping_up', false], ['topping_up', 'offscreen_waiting', false],
    ['topping_up', 'offscreen_catching_up', false],
  ]) assert.equal(M(from, to, pane), false, `${from} > ${to}${pane ? ' (new hidden pane)' : ''}`);
  // the setter refuses an illegal move and leaves the mode alone
  assert.equal(C.state.transcriptMode, 'catching_up');
  assert.equal(C.setTranscriptMode('redrawing'), false);
  assert.equal(C.state.transcriptMode, 'catching_up');
  // a walk through a real switch to a chat whose bridge is still opening
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  assert.equal(C.state.transcriptMode, 'live');
  C.handle({ type: 'clear_panes' });
  assert.equal(C.state.transcriptMode, 'redrawing', 'a /new or /resume redraws on screen');
  C.handle({ type: 'ready' });
  assert.equal(C.state.transcriptMode, 'live');
  C.switchTo('sidB');
  assert.equal(C.state.transcriptMode, 'offscreen_catching_up');
  C.handle({ type: 'hello', bridge_id: 'b2', resuming: true });
  C.handle({ type: 'ready' });
  assert.equal(C.state.transcriptMode, 'offscreen_catching_up', 'a replayed ready changes nothing');
  C.handle({ type: 'replay_done' });
  assert.equal(C.state.transcriptMode, 'offscreen_waiting', 'opening chat: wait for its live ready');
  C.handle({ type: 'clear_panes' });
  assert.equal(C.state.transcriptMode, 'offscreen_redrawing');
  C.handle({ type: 'ready' });
  assert.equal(C.state.transcriptMode, 'live', 'the hidden pane swaps in at the ready');
});

test('chat switch: reattach to the target bridge, optimistic cached render, offscreen reconcile, nothing of A under B',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, transcript, wsUrls } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const projects = active => ({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
    projects: [{
      id: 'p1', title: 'P', active: true, session_count: 2,
      sessions: [
        { session_id: 'sidA', title: 'Chat A', updated_at: new Date().toISOString(), active: active === 'sidA' },
        { session_id: 'sidB', title: 'Chat B', updated_at: new Date().toISOString(), active: active === 'sidB' },
      ],
    }],
  });
  C.handle(projects('sidA'));
  assert.equal(C.state.currentSid, 'sidA');
  C.handle({ type: 'user_echo', text: 'hello from A' });
  C.handle({ type: 'room', speaker: 'claude', text: 'A says hi' });
  // switch to B (first visit, no live bridge for it yet): the tab reconnects
  // with ?chat=sidB; A's words leave the screen at once (nothing of A may be
  // seen under B's name), and the syncing pill says B is on its way
  C.switchTo('sidB');
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=sidB$/, 'reattaches to the target chat');
  assert.doesNotMatch(transcript.textContent, /hello from A/, 'A is not shown under B');
  assert.equal(doc.getElementById('sync').hasAttribute('hidden'), false, 'syncing pill shows');
  // a freshly spawned bridge answers with resuming:true and replays its
  // interstitial startup burst — none of which may blank or paint the pane
  C.handle({ type: 'hello', bridge_id: 'b2', resuming: true });
  C.handle({ type: 'room', speaker: 'system', text: 'Council room ready.' });
  C.handle({ type: 'replay_done', count: 1 });
  assert.doesNotMatch(transcript.textContent, /Council room ready/, 'startup replay of a resuming bridge stays offscreen');
  C.handle({ type: 'clear_panes' });
  C.handle({ type: 'restore', entries: [{ speaker: 'user', text: 'hello from B' }, { speaker: 'codex', text: 'B replies' }] });
  assert.doesNotMatch(transcript.textContent, /B replies/, 'replay builds offscreen');
  C.handle(projects('sidB'));
  C.handle({ type: 'ready' });
  assert.match(transcript.textContent, /B replies/, 'ready swaps the fresh transcript in');
  assert.doesNotMatch(transcript.textContent, /hello from A/);
  assert.doesNotMatch(transcript.textContent, /Council room ready/, 'interstitial startup events are dropped');
  assert.equal(doc.getElementById('sync').hasAttribute('hidden'), true);
  // switch BACK to A: instant render from the cache, before any server event
  C.switchTo('sidA');
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=sidA$/);
  assert.match(transcript.textContent, /hello from A/, 'cached transcript paints instantly');
  assert.match(transcript.textContent, /A says hi/);
  assert.ok(C.sessionCache.has('sidB'), 'outgoing chat was snapshotted');
  // A's bridge is still alive: its history replay reconciles at replay_done
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'user_echo', text: 'hello from A' });
  C.handle({ type: 'room', speaker: 'claude', text: 'A says hi' });
  C.handle(projects('sidA'));
  C.handle({ type: 'replay_done', count: 3 });
  assert.match(transcript.textContent, /A says hi/);
  assert.equal(doc.getElementById('sync').hasAttribute('hidden'), true);
  // tapping the already-live chat is a no-op, not a redundant reattach
  const n = wsUrls.length;
  C.switchTo('sidA');
  assert.equal(wsUrls.length, n, 'no reconnect for the active chat');
});

test('links are clickable, text stays selectable, passwords get a copy chip',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  // bot message: URL becomes an anchor; escaping still holds
  C.handle({
    type: 'room', speaker: 'claude',
    text: 'see https://tunnel.trycloudflare.com/x?a=1&b=2. also <script>alert(1)</script>',
  });
  const body = doc.querySelector('.msg.claude .body');
  const a = body.querySelector('a');
  assert.ok(a, 'URL rendered as an anchor');
  assert.equal(a.getAttribute('href'), 'https://tunnel.trycloudflare.com/x?a=1&b=2');
  assert.equal(a.getAttribute('target'), '_blank');
  assert.match(a.getAttribute('rel'), /noopener/);
  assert.equal(body.querySelector('script'), null, 'markup stays escaped');
  assert.match(body.textContent, /<script>alert\(1\)<\/script>/);
  // trailing punctuation is prose, not URL
  assert.doesNotMatch(a.getAttribute('href'), /\.$/);
  // share line: URL is a link, password is a tap-to-copy chip
  C.handle({ type: 'room', speaker: 'system', text: 'share this: https://council.example.com   password: ab12cd34ef' });
  const sys = [...doc.querySelectorAll('.msg.system')].pop();
  assert.ok(sys.querySelector('a[href="https://council.example.com"]'), 'share URL is clickable');
  const chip = sys.querySelector('.copy-chip');
  assert.ok(chip, 'password renders as a copy chip');
  assert.equal(chip.getAttribute('data-copy'), 'ab12cd34ef');
  // tapping the chip copies via the clipboard API
  let copied = null;
  Object.defineProperty(w.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: txt => { copied = txt; return Promise.resolve(); } },
  });
  chip.click();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(copied, 'ab12cd34ef');
  // user echo with attachments renders inline thumbnails
  C.handle({ type: 'user_echo', text: 'look', attachments: [{ id: 'x', path: '/tmp/x.png', type: 'image', url: '/uploads/2026-07/x.png' }] });
  const img = doc.querySelector('.msg.user .att-img');
  assert.ok(img, 'sent message shows the image');
  assert.equal(img.getAttribute('src'), '/uploads/2026-07/x.png');
  // a text file is a named chip, never a broken <img>: kind in capitals and
  // the reader's own filename, linking to the stored file
  C.handle({ type: 'user_echo', text: 'read this', attachments: [{ id: 'y', path: '/tmp/y.md', type: 'file', name: 'My notes.md', url: '/uploads/2026-07/y.md' }] });
  const chips = doc.querySelectorAll('.msg.user .att-doc-link');
  const last = chips[chips.length - 1];
  assert.ok(last, 'sent message shows a file chip');
  assert.equal(last.textContent, 'MD · My notes.md');
  assert.equal(last.getAttribute('href'), '/uploads/2026-07/y.md');
  assert.equal(doc.querySelectorAll('.msg.user .att-img').length, 1, 'the .md did not become an image');
  // nothing in the stylesheet blocks selection on message text (the only
  // user-select:none allowed is the decorative avatar mark), and the
  // transcript explicitly opts into selection for iOS long-press
  const css = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'style.css'), 'utf8');
  // decorative marks and the per-message button row are the only things
  // allowed to opt out — everything a speaker actually said stays selectable
  for (const m of css.matchAll(/([^{}]+)\{[^{}]*user-select:\s*none[^{}]*\}/g)) {
    assert.match(m[1].trim(), /\.avatar|\.msg-acts/,
      `only avatars and the message action row may block selection: ${m[1].trim()}`);
  }
  assert.match(css, /#transcript\s*\{[^}]*user-select:\s*text/, 'transcript opts into selection');
  // the attach affordance is phone-real: picker that lets iOS offer
  // camera + library + Files (accept includes image/* and PDFs, no
  // capture attr), plus multiple
  const file = doc.getElementById('file');
  assert.equal(file.getAttribute('accept'), 'image/*,application/pdf,.xlsx,.xls,.docx,.doc,.md,.markdown,.txt,.csv,.json,text/markdown,text/plain');
  assert.equal(file.hasAttribute('capture'), false, 'no capture attr — keeps the library option on iOS');
  assert.ok(file.hasAttribute('multiple'));
  assert.ok(doc.getElementById('attach'), 'attach button present');
  assert.match(css, /#input\s*\{[^}]*font:\s*16px/, '16px input font (no iOS zoom-on-focus)');
});

test('markdown "> " lines render as a blockquote draft box with its own copy button',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: [
    'Suggested reply:',
    '',
    '> Hi Andrew,',
    '> Thanks — £31,450 looks sensible to me.',
    '>',
    '> Best,',
    '> Angadh',
    '',
    'I will check the plan next.',
  ].join('\n') });
  const body = doc.querySelector('.msg.claude .body');
  const bq = body.querySelector('blockquote');
  assert.ok(bq, '"> " lines become a real <blockquote>');
  assert.ok(!bq.textContent.includes('>'), 'no literal angle brackets survive');
  assert.equal(bq.querySelectorAll('p').length, 2, 'a blank "> " splits paragraphs');
  assert.match(bq.querySelectorAll('p')[0].textContent, /Hi Andrew,\nThanks/,
    'quoted line breaks survive inside a paragraph');
  assert.ok(bq.querySelector('.bq-copy'), 'the draft box carries its own copy button');
  assert.ok(!body.textContent.startsWith('>'), 'prose around the quote is untouched');
});

test('markdown tables render as real tables; cells escaped; bare pipes stay prose',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: [
    'Sign-off sheet:',
    '',
    '| Step | Owner | Status |',
    '| --- | :---: | ---: |',
    '| Schema | Claude | **done** |',
    '| Cutover | <script>x</script> | pending |',
    '',
    'Ping me when signed.',
  ].join('\n') });
  const body = doc.querySelector('.msg.claude .body');
  const table = body.querySelector('.tbl-wrap table');
  assert.ok(table, 'markdown table renders as a real <table>');
  assert.equal(table.querySelectorAll('thead th').length, 3);
  assert.equal(table.querySelectorAll('tbody tr').length, 2);
  assert.match(table.querySelectorAll('thead th')[1].getAttribute('style') || '', /center/);
  assert.match(table.querySelectorAll('thead th')[2].getAttribute('style') || '', /right/);
  assert.ok(table.querySelector('tbody strong'), 'inline formatting works inside cells');
  assert.equal(table.querySelector('script'), null, 'cell markup stays escaped');
  assert.match(table.textContent, /<script>x<\/script>/);
  assert.match(body.textContent, /Sign-off sheet:/);
  assert.match(body.textContent, /Ping me when signed\./);
  // a lone piped line with no delimiter row is prose, not a table
  C.handle({ type: 'room', speaker: 'codex', text: 'either A | B works\nyour call' });
  const cx = [...doc.querySelectorAll('.msg.codex .body')].pop();
  assert.equal(cx.querySelector('table'), null);
  assert.match(cx.textContent, /A \| B/);
});

test('user messages render markdown too — links, bold and lists, same renderer as the bots',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'user_echo', text:
    'Another study by Damon Binder derives a similarly ' +
    '[explosive economic growth rate](https://defensesindepth.bio/2026/growth) from the ' +
    'same **premises**.\n\n- check the elasticity\n- check the [replication](https://example.org/r)' });
  const body = doc.querySelector('.msg.user .body');
  const a = body.querySelector('a');
  assert.ok(a, 'a markdown link in the human turn becomes a real anchor');
  assert.equal(a.getAttribute('href'), 'https://defensesindepth.bio/2026/growth');
  assert.equal(a.textContent, 'explosive economic growth rate');
  assert.equal(a.getAttribute('target'), '_blank');
  assert.match(a.getAttribute('rel'), /noopener/);
  assert.ok(body.querySelector('strong'), '**bold** renders');
  assert.equal(body.querySelectorAll('.md-list li').length, 2, 'the list is a real list');
  assert.equal(body.querySelectorAll('.md-list li a').length, 1, 'links inside list items too');
  assert.doesNotMatch(body.textContent, /\[explosive/, 'no raw markdown left in the text');
  // …and the same for a bot turn: one renderer, one result
  C.handle({ type: 'room', speaker: 'claude', text: 'see [the note](https://example.org/n)' });
  assert.equal(doc.querySelector('.msg.claude .body a').textContent, 'the note');
  // a javascript: url is never linkified
  C.handle({ type: 'room', speaker: 'codex', text: 'careful: [x](javascript:alert(1))' });
  const cx = doc.querySelector('.msg.codex .body');
  assert.equal(cx.querySelector('a'), null);
  assert.match(cx.textContent, /\[x\]\(javascript:alert\(1\)\)/);
  // a root-relative path is a real link (files the council serves itself)…
  C.handle({ type: 'room', speaker: 'claude', text:
    '[Open the final timeline](/files/projects/plan-a-timeline.html)' });
  const msgs = doc.querySelectorAll('.msg.claude .body');
  const rel = msgs[msgs.length - 1].querySelector('a');
  assert.ok(rel, 'root-relative markdown link becomes an anchor');
  assert.equal(rel.getAttribute('href'), '/files/projects/plan-a-timeline.html');
  assert.equal(rel.textContent, 'Open the final timeline');
  // …but a protocol-relative "//host" is cross-origin in disguise: literal
  C.handle({ type: 'room', speaker: 'codex', text: '[x](//evil.example/p)' });
  const cxs = doc.querySelectorAll('.msg.codex .body');
  assert.equal(cxs[cxs.length - 1].querySelector('a'), null);
});

test('room-protocol envelopes never reach the prose — they render as a metadata chip',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  // the reported shape: prose, then the envelope on its own line, then a list
  C.handle({ type: 'room', speaker: 'claude', text: [
    'I read the draft end to end.',
    '',
    '{"status":"continuing","next":"@codex","writer":"@codex","summary":"Checking the draft\'s few high-impact factual claims"}',
    '',
    '- the growth figure traces to [a note](https://example.org/n)',
    '- the survey is stale',
  ].join('\n') });
  const msg = doc.querySelector('.msg.claude');
  const body = msg.querySelector('.body');
  assert.doesNotMatch(body.textContent, /"status"|continuing|@codex/, 'no JSON in the prose');
  assert.match(body.textContent, /I read the draft end to end\./);
  assert.equal(body.querySelectorAll('.md-list li').length, 2, 'the list after the envelope survives');
  assert.ok(body.querySelector('.md-list li a'), 'and keeps its links');
  const env = msg.querySelector('.env-row .env');
  assert.ok(env, 'the envelope renders as its own chip');
  assert.match(env.textContent, /continuing/);
  assert.match(env.textContent, /Checking the draft's few high-impact factual claims/);
  assert.match(env.textContent, /over to @codex/);
  assert.ok(!body.contains(env), 'the chip is metadata, outside the message body');

  // pretty-printed, fenced, at the very end: the fence goes with it
  C.handle({ type: 'room', speaker: 'codex', text: [
    'Agreed on all four.',
    '',
    '```json',
    '{',
    '  "status": "converged",',
    '  "next": "@user",',
    '  "summary": "both of us agree"',
    '}',
    '```',
  ].join('\n') });
  const cx = [...doc.querySelectorAll('.msg.codex')].pop();
  assert.equal(cx.querySelector('.body pre'), null, 'no orphan code block left behind');
  assert.doesNotMatch(cx.querySelector('.body').textContent, /```|status/);
  assert.match(cx.querySelector('.env').textContent, /converged/);
  assert.match(cx.querySelector('.env').textContent, /back to you/);

  // …and at the START of a message, which the old trailing-only strip missed
  C.handle({ type: 'room', speaker: 'claude', text:
    '{"status":"blocked","next":"@user","summary":"need a decision"}\nI cannot go further without you.' });
  const first = [...doc.querySelectorAll('.msg.claude')].pop();
  assert.equal(first.querySelector('.body').textContent.trim(), 'I cannot go further without you.');
  assert.match(first.querySelector('.env').className, /env-blocked/);

  // a half-streamed envelope is hidden while it arrives, never shown mid-JSON
  C.handle({ type: 'stream', kind: 'text_delta', model: 'claude', stream_id: 9, text: 'Done.\n\n{"status":"cont' });
  // drained onto the screen first — the typewriter holds back what has not
  // been revealed yet, and this assertion is about the ENVELOPE being held
  // back, which is a different thing and has to be seen on its own
  for (let i = 0; i < 40 && !/Done/.test(doc.querySelector('.msg.claude.streaming .body').textContent); i++) C.typeDrain();
  const live = doc.querySelector('.msg.claude.streaming .body');
  assert.equal(live.textContent.trim(), 'Done.');
  // JSON that is NOT the room footer stays exactly where the bot put it
  C.handle({ type: 'room', speaker: 'codex', text: 'the API replied {"status":"ok","code":200,"body":null}' });
  assert.match([...doc.querySelectorAll('.msg.codex .body')].pop().textContent, /"code":200/);
});

test('task lists in the owner\'s own message are real checkboxes and the ticks survive a re-render',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  const RECS = 'Recommended fixes:\n\n- [ ] Replace the growth citation\n- [x] Re-pull the dataset\n- [ ] Fix the deflator';
  C.handle({ type: 'user_echo', text: RECS });
  const body = doc.querySelector('.msg.user .body');
  const boxes = [...body.querySelectorAll('input.md-tick')];
  assert.equal(boxes.length, 3, 'three real checkboxes');
  assert.deepEqual(boxes.map(b => b.checked), [false, true, false], 'source state is honoured');
  assert.ok(body.querySelector('li.md-task.done'), 'a ticked item reads as done');
  assert.ok(body.querySelector('ul.md-tasklist'), 'the list drops its bullets for the ticks');
  assert.equal(doc.getElementById('tasks-sec').hasAttribute('hidden'), true,
    'the owner\'s own list is not a bot issue: the shared list stays empty');

  boxes[0].checked = true;
  boxes[0].dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.ok(boxes[0].parentNode.classList.contains('done'), 'the item strikes through immediately');
  assert.match(w.localStorage.getItem('council-ticks') || '', /"on":\[0,1\]/);

  C.handle({ type: 'clear_panes' });
  C.handle({ type: 'user_echo', text: RECS });
  const again = [...doc.querySelectorAll('.msg.user .body input.md-tick')];
  assert.deepEqual(again.map(b => b.checked), [true, true, false], 'the tick came back with the message');
});

test('every message carries a copy button that puts rich HTML and plain markdown on the clipboard',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  const written = [];
  w.ClipboardItem = class { constructor(items) { this.items = items; } };
  w.Blob = class { constructor(parts, opts) { this.text = String(parts[0]); this.type = (opts || {}).type; } };
  Object.defineProperty(w.navigator, 'clipboard', {
    configurable: true,
    value: { write: items => { written.push(items[0]); return Promise.resolve(); }, writeText: () => Promise.resolve() },
  });
  C.handle({ type: 'room', speaker: 'claude', text:
    'Try [the note](https://example.org/n).\n\n{"status":"continuing","next":"@user","summary":"done"}' });
  const msg = doc.querySelector('.msg.claude');
  const btn = msg.querySelector('.msg-copy');
  assert.ok(btn, 'agent messages get a copy button');
  btn.click();
  await new Promise(r => setTimeout(r, 5));
  assert.equal(written.length, 1, 'one clipboard write');
  const item = written[0].items;
  assert.match(item['text/html'].text, /<a href="https:\/\/example\.org\/n"/, 'HTML flavour keeps the anchor');
  assert.match(item['text/plain'].text, /\[the note\]\(https:\/\/example\.org\/n\)/, 'plain flavour is the markdown');
  assert.doesNotMatch(item['text/plain'].text, /"status"/, 'the protocol footer is not part of the message');
  // the human's own turn is copyable too
  C.handle({ type: 'user_echo', text: 'my **turn**' });
  assert.ok(doc.querySelector('.msg.user .msg-copy'), 'so is the user bubble');
  // no clipboard API at all: the button must not throw
  delete w.ClipboardItem;
  doc.querySelector('.msg.user .msg-copy').click();
  await new Promise(r => setTimeout(r, 5));
});

test('speakers are tellable apart: a colour AND a typeface each, and the user bubble is its own thing',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async () => {
  const css = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'style.css'), 'utf8');
  assert.match(css, /--font-claude:/);
  assert.match(css, /--font-codex:/);
  assert.match(css, /\.msg\.claude \.body \{[^}]*font-family:\s*var\(--font-claude\)/);
  assert.match(css, /\.msg\.codex \.body \{[^}]*font-family:\s*var\(--font-codex\)/);
  assert.match(css, /\.msg\.user \{[^}]*--author:\s*var\(--you\)/, 'the user bubble has its own accent');
  // every speaker colour is defined in BOTH themes, so neither mode inherits
  // a value picked for the other one
  for (const tok of ['--claude', '--codex', '--you']) {
    const light = css.match(new RegExp(':root\\[data-theme="light"\\][^}]*' + tok + ':'));
    const dark = css.match(new RegExp(':root\\[data-theme="dark"\\][^}]*' + tok + ':'));
    assert.ok(light, `${tok} defined for the light theme`);
    assert.ok(dark, `${tok} defined for the dark theme`);
  }
});

// ------------------------------------------- UI: model switcher + exhaustion

test('agents panel: per-agent model select, rounded gauge, relay provenance, relay buttons',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  // scoped model lists seed the picker; status carries the current per-agent model
  C.handle({ type: 'completion_context', global: ['/status'], scoped: {
    '/model @claude ': ['claude-fable-5', 'claude-opus-4-8', 'claude-haiku-4-5'],
    '/model @codex ': ['gpt-5.6-sol', 'gpt-5.5'],
  } });
  C.handle({ type: 'status', route: '@all', project: 'p',
    claude_pct: 43.21739130434783, codex_pct: 5.4,
    claude_tokens: 86435, claude_window: 200000, codex_tokens: 10800, codex_window: 200000,
    claude_model: 'claude-fable-5', codex_model: 'gpt-5.6-sol',
    claude_last_relay_at: new Date(Date.now() - 12.5 * 60000).toISOString(),
    claude_last_relay_tier: 'self' });
  const cards = doc.getElementById('agent-cards');
  assert.match(cards.textContent, /Claude/);
  assert.match(cards.textContent, /Codex/);
  const claudeSel = cards.querySelector('select.ms-select[data-agent="claude"]');
  assert.ok(claudeSel, 'claude model <select> renders');
  assert.equal(claudeSel.value, 'claude-fable-5', 'current model is preselected');
  assert.equal(claudeSel.querySelectorAll('option').length, 3, 'all scoped claude models offered');

  // gauge + meta: whole percents and compact tokens — no float spew anywhere
  const cc = cards.querySelector('.agent-card[data-agent="claude"]');
  assert.equal(cc.querySelector('.ac-pct').textContent, '43%');
  assert.equal(cc.querySelector('.ac-tok').textContent, '86k / 200k');
  assert.ok(cc.querySelector('.ac-tick'), 'auto-relay threshold tick present');
  // relay provenance ("is its memory fresh?")
  assert.match(cc.querySelector('.ac-fresh').textContent, /memory reset 12m ago · self handoff/);
  const cx = cards.querySelector('.agent-card[data-agent="codex"]');
  assert.match(cx.querySelector('.ac-fresh').textContent, /no relay yet/);
  // ambient top-strip summary is rounded too
  assert.equal(doc.getElementById('st-ctx').textContent, 'C 43% · X 5%');
  // session facts render in the panel
  assert.match(doc.getElementById('ap-facts').textContent, /@all/);

  // selecting a model sends the exact bridge command through the input path
  claudeSel.value = 'claude-opus-4-8';
  claudeSel.dispatchEvent(new w.Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(posts.pop(), { url: '/input', body: { bridge: 'b1', text: '/model @claude claude-opus-4-8', attachments: [] } });

  // per-agent relay and relay-both send plain slash commands
  cards.querySelector('.agent-card[data-agent="codex"] .ac-relay').click();
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(posts.pop(), { url: '/input', body: { bridge: 'b1', text: '/relay @codex', attachments: [] } });
  doc.getElementById('relay-both').click();
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(posts.pop(), { url: '/input', body: { bridge: 'b1', text: '/relay @both', attachments: [] } });
});

test('agents panel: per-agent effort picker, seeded from the scoped levels and the status snapshot',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'completion_context', global: ['/status'], scoped: {
    '/effort @claude ': ['low', 'medium', 'high', 'xhigh'],
    '/effort @codex ': ['minimal', 'low', 'medium', 'high', 'max'],
  } });
  C.handle({ type: 'status', route: '@all', project: 'p',
    claude_model: 'claude-fable-5', codex_model: 'gpt-5.6-sol',
    claude_effort: 'high', codex_effort: 'medium' });
  const cards = doc.getElementById('agent-cards');
  const ce = cards.querySelector('select[data-effort="claude"]');
  assert.ok(ce, 'claude effort <select> renders');
  // asserted through the `selected` attribute, not select.value: happy-dom
  // mis-resolves selectedIndex for a selected option past the second one
  assert.equal(ce.querySelector('option[selected]').value, 'high',
    'the level the bridge reports is preselected');
  assert.deepEqual([...ce.querySelectorAll('option')].map(o => o.value).filter(Boolean),
    ['low', 'medium', 'high', 'xhigh'], 'exactly the levels the controller accepts');
  assert.equal(cards.querySelector('select[data-effort="codex"] option[selected]').value, 'medium');
  // …and picking one sends the plain slash command, like every other control
  ce.value = 'xhigh';
  ce.dispatchEvent(new w.Event('change', { bubbles: true }));
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(posts.pop(), { url: '/input', body: { bridge: 'b1', text: '/effort @claude xhigh', attachments: [] } });
  // a bridge too old to report effort still offers the levels (fallback list)
  const { doc: d2, C: C2 } = await mkHarness(t);
  C2.handle({ type: 'status', route: '@all', project: 'p' });
  assert.ok(d2.querySelector('select[data-effort="codex"] option[value="max"]'),
    'fallback effort levels without a completion_context');
});

test('credit exhaustion flags the agent (avatar + notice), clears on a normal turn, and warns before send',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'completion_context', global: [], scoped: {
    '/model @claude ': ['claude-fable-5', 'claude-opus-4-8'], '/model @codex ': ['gpt-5.6-sol'],
  } });
  C.handle({ type: 'status', claude_model: 'claude-fable-5', codex_model: 'gpt-5.6-sol' });

  // an exhaustion turn from Claude (observed string) flags it out-of-credits
  C.handle({ type: 'room', speaker: 'claude',
    text: "You've hit your monthly spend limit. Run /usage-credits to manage your limit and keep using Fable 5 or switch models to continue this chat." });
  assert.ok(C.state.exhausted.claude, 'claude flagged exhausted');
  const ring = doc.querySelector('#avatars .avatar-ring.exhausted');
  assert.ok(ring, 'avatar shows the out-of-credits state');
  assert.ok(ring.querySelector('.warn-badge'), 'avatar carries a ⚠ badge');
  const notice = doc.querySelector('.msg.notice.exhaust[data-agent="claude"]');
  assert.ok(notice, 'an inline exhaustion notice appears at the point of use');
  assert.match(notice.textContent, /out of credits/);
  assert.ok(notice.querySelector('select.ms-select[data-agent="claude"]'), 'notice offers a one-tap model switch');
  assert.ok(notice.querySelector('.notice-retry[data-retry="codex"]'), 'notice offers retry with @codex');

  // a subsequent normal turn from Claude clears the flag
  C.handle({ type: 'room', speaker: 'claude', text: 'Here is my normal reply, all good.' });
  assert.equal(C.state.exhausted.claude, null, 'normal output clears the exhausted flag');
  assert.equal(doc.querySelector('#avatars .avatar-ring.exhausted'), null, 'avatar recovers');

  // re-flag, then composing a mention to the flagged agent warns BEFORE sending
  C.handle({ type: 'room', speaker: 'claude', text: 'insufficient credits — out of credits' });
  assert.ok(C.state.exhausted.claude);
  const input = doc.getElementById('input');
  input.value = '@claude please take a look';
  input.dispatchEvent(new w.Event('input'));
  const warn = doc.getElementById('presend-warn');
  assert.equal(warn.hasAttribute('hidden'), false, 'pre-send warning shows for a mention to an exhausted agent');
  assert.match(warn.textContent, /out of credits/);
  // pressing Enter holds the message rather than sending into a void
  const n = posts.length;
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(posts.length, n, 'message is held, not sent');
  assert.equal(input.value, '@claude please take a look', 'the composed text is preserved');
  // the "tag @codex" affordance rewrites the mention; then it sends cleanly
  warn.querySelector('.pw-tag').click();
  assert.match(input.value, /@codex/);
  assert.equal(warn.hasAttribute('hidden'), true, 'warning clears once the mention no longer targets the exhausted agent');
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', metaKey: true }));
  await new Promise(r => setTimeout(r, 5));
  assert.match(posts.pop().body.text, /@codex/, 'retagged message sends to the healthy agent');
});

// ------------------------------------------------ UI: subagent progress lane

test('subagent lane: a Task opens a running row, nested tools tick it, the Task result collapses it to a summary, turn end freezes',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  // a Task/Agent tool_use (carrying agent_label) opens a named, running row
  C.handle({ type: 'stream', kind: 'tool_start', model: 'claude', tool_id: 'ag1', name: 'Task', agent_label: 'research the codebase' });
  const card = doc.querySelector('.msg.lane');
  assert.ok(card, 'a lane card appears inline in the transcript');
  let row = card.querySelector('.lane-row');
  assert.ok(row.classList.contains('running'), 'the row is running');
  assert.ok(row.querySelector('.lane-dot.running'), 'a running status dot');
  assert.match(row.textContent, /research the codebase/, 'the Task description names the row');
  assert.equal(C.state.lanes.ag1.status, 'running');

  // a tool nested under the subagent (parent_tool_use_id === the Task id)
  // updates the row's latest activity and bumps the tool count; a long path
  // is middle-truncated so both ends stay legible
  C.handle({ type: 'stream', kind: 'tool_start', model: 'claude', tool_id: 't1', name: 'Read',
    parent_tool_use_id: 'ag1', input_preview: JSON.stringify({ file_path: '/a/very/long/path/to/some/deeply/nested/module/directory/file.py' }) });
  assert.equal(C.state.lanes.ag1.tools, 1);
  const act = doc.querySelector('.msg.lane .lane-act');
  assert.match(act.textContent, /Read ·/, 'activity shows ToolName · target');
  assert.match(act.textContent, /file\.py/, 'the target tail survives truncation');
  assert.match(act.textContent, /…/, 'the long path is middle-truncated');
  C.handle({ type: 'stream', kind: 'tool_start', model: 'claude', tool_id: 't2', name: 'Grep',
    parent_tool_use_id: 'ag1', input_preview: JSON.stringify({ pattern: 'foo' }) });
  assert.equal(C.state.lanes.ag1.tools, 2);
  // a nested tool_done doesn't close the lane (only the Task's own result does)
  C.handle({ type: 'stream', kind: 'tool_done', model: 'claude', tool_id: 't1', name: 'Read', parent_tool_use_id: 'ag1' });
  assert.equal(C.state.lanes.ag1.status, 'running');

  // the Task's OWN result (tool_id === the lane id) collapses it to a summary
  C.handle({ type: 'stream', kind: 'tool_done', model: 'claude', tool_id: 'ag1', name: 'Task' });
  assert.equal(C.state.lanes.ag1.status, 'done');
  row = doc.querySelector('.msg.lane .lane-row');
  assert.ok(row.classList.contains('done'), 'the row collapses to done');
  assert.ok(row.querySelector('.lane-dot.done'), 'a done status dot');
  assert.match(row.textContent, /2 tools/, 'the summary shows the tool-call count');

  // turn end freezes the lane state and detaches the card; the frozen card
  // stays in the transcript so the past turn still shows what its agent did
  C.handle({ type: 'ready' });
  assert.equal(Object.keys(C.state.lanes).length, 0, 'lane state is cleared for the next turn');
  assert.equal(C.state.laneCard, null, 'the next turn opens a fresh card');
  assert.ok(doc.querySelector('.msg.lane'), 'the frozen lane persists in the transcript');
  assert.equal(C.state.laneTimer, null, 'the elapsed-clock timer is stopped');
});

test('subagent lane: a turn still running at ready freezes its row to done (never a stuck spinner)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'stream', kind: 'tool_start', model: 'claude', tool_id: 'ag1', name: 'Agent', agent_label: 'draft the plan' });
  assert.equal(C.state.lanes.ag1.status, 'running');
  // the turn ends without a Task result event (interrupt, error): the row is
  // frozen to done rather than left spinning forever
  C.handle({ type: 'ready' });
  const row = doc.querySelector('.msg.lane .lane-row');
  assert.ok(row.classList.contains('done'), 'the row is frozen to done at turn end');
  assert.equal(C.state.laneTimer, null);
});

// -------------------------------------------------- UI: chat id in the URL

test('build card: Esc ends it as "cancelled", live and after a reload; a finished card is never revived (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const meta = { id: 's1:agent:1', card: 'report', summoned_by: 'claude', label: 'Claude Opus 5.5 (high)', status: 'working', elapsed_s: 0 };
  const status = () => doc.querySelector('.msg.agent .agent-status').textContent;
  C.handle({ type: 'room', speaker: 'claude', text: 'summoning', stream_id: 'x:claude:1' });
  C.handle({ type: 'room', speaker: 'agent', text: 'building…', stream_id: 's1:agent:1:card', agent: meta });
  assert.match(status(), /^working…/);
  // a live card is not guessed at: a ready leaves it working, and its real
  // end still lands afterwards
  C.handle({ type: 'room', speaker: 'agent', text: 'building…', stream_id: 's1:agent:3:card', agent: { ...meta, id: 's1:agent:3' } });
  C.handle({ type: 'ready' });
  const live = doc.querySelector('.msg.agent[data-agent-id="s1:agent:3"]');
  assert.equal(live.dataset.status, 'working');
  C.handle({ type: 'room', speaker: 'agent', text: 'Built it.', stream_id: 's1:agent:3:card', agent: { ...meta, id: 's1:agent:3', status: 'done', elapsed_s: 70 } });
  assert.equal(live.querySelector('.agent-status').textContent, 'done in 1:10');
  // Esc: the controller reports the card as cancelled
  C.handle({ type: 'room', speaker: 'agent', text: 'Cancelled before it finished.', stream_id: 's1:agent:1:card', agent: { ...meta, status: 'cancelled', elapsed_s: 42 } });
  C.handle({ type: 'ready' });
  assert.equal(status(), 'cancelled after 0:42');
  assert.equal(doc.querySelector('.msg.agent').dataset.status, 'cancelled');
  // a late "working" entry cannot bring it back
  C.handle({ type: 'room', speaker: 'agent', text: 'building…', stream_id: 's1:agent:1:card', agent: meta });
  assert.equal(status(), 'cancelled after 0:42');
  // a saved chat from before this fix: restored "working" with no end, then
  // the turn's ready — the card can only have been stopped
  C.handle({ type: 'clear_panes' });
  C.handle({ type: 'restore', entries: [
    { speaker: 'claude', text: 'summoning' },
    { speaker: 'agent', text: 'building…', agent: { ...meta, id: 's1:agent:2', started_at: Date.now() / 1000 - 65 } },
  ] });
  assert.match(status(), /^working…/);
  C.handle({ type: 'ready' });
  assert.match(status(), /^cancelled after 1:0[45]$/);
  assert.ok(!doc.querySelector('.msg.agent.working'), 'no clock left running');
});

// ---------------------------------------- summoners side by side, brief rows, status strip

test('brief rule: the page splits `summon:` blocks the way core/summon.py parse_summon_requests does', () => {
  // expected values are what the Python parser returns for the same texts
  const cases = [
    ['Sure.\nsummon: [ui] Build the page. Use tokens.\nIt continues here.\n\nAfter.', ['[ui] Build the page. Use tokens. It continues here.']],
    ['Plan.\n\nsummon: [logic] Fix the parser.\nsummon: Write docs for it.\n\nDone.', ['[logic] Fix the parser.', 'Write docs for it.']],
    ['Go.\nsummon: Do the thing.\n{"status": "continue", "next": "@user", "summary": "x"}', ['Do the thing.']],
    ['Look:\n```\nsummon: not a brief\n```\nsummon: Real one.', ['Real one.']],
    ['summon: Same.\n\nsummon: Same.\n\nsummon:\n\nsummon: **Bold one**', ['Same.', 'Bold one']],
  ];
  const src = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'app.js'), 'utf8');
  assert.match(src, /parse_summon_requests/, 'the mirror says what it mirrors');
  return import('node:vm').then(vm => {
    // pull the pure functions out of the IIFE source: they depend on nothing else
    const grab = n => { const a = src.indexOf(n); return src.slice(a, src.indexOf('\n  }\n', a) + 4); };
    const code = ['const SUMMON_LINE_RE', 'const SUMMON_MARKER_RE', 'const SUMMON_TAG_RE', 'const FENCE_SPAN_RE']
      .map(n => src.slice(src.indexOf(n), src.indexOf('\n', src.indexOf(n)) + 1)).join('') +
      grab('function unwrapLine') + grab('function summonBlocks') +
      'const summonBriefs = text => summonBlocks(text).filter(b => b.counted).map(b => b.brief);';
    const ctx = vm.createContext({});
    vm.runInContext(code + ';this.summonBriefs = summonBriefs; this.summonBlocks = summonBlocks;', ctx);
    for (const [text, want] of cases) assert.deepEqual([...ctx.summonBriefs(text)], want, text);
    // display: the block's lines, the tag and a duplicate that is shown but not counted
    const b = ctx.summonBlocks('x\nsummon: [ui] A.\nmore\n\nsummon: B.\n\nsummon: B.');
    assert.equal(JSON.stringify(b.map(x => [x.start, x.end, x.tag, x.counted])), JSON.stringify([[1, 2, 'ui', true], [4, 4, '', true], [6, 6, '', false]]));
  });
});

const HARNESS_SKIP = { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' };
const agentMeta = (n, who, extra = {}) => ({ id: `s9:agent:${n}`, card: 'report', summoned_by: who, parent_stream_id: `p:${who}:1`,
  cli: who, label: who === 'claude' ? 'Claude Opus 5.5 (high)' : 'GPT-5.6 Sol (high)', brief: `Task number ${n}. It goes on and on.`, status: 'working', elapsed_s: 0, ...extra });
const sendAgent = (C, m, status, text = 'building…') => C.handle({ type: 'room', speaker: 'agent', text, stream_id: `${m.id}:card`, agent: { ...m, status, elapsed_s: 7 } });
const bothSummon = C => {
  C.handle({ type: 'user_echo', text: 'go' });
  C.handle({ type: 'room', speaker: 'claude', text: 'mine\n\nsummon: Task number 1. It goes on and on.', stream_id: 'p:claude:1' });
  C.handle({ type: 'room', speaker: 'codex', text: 'mine too\n\nsummon: Task number 3. It goes on and on.', stream_id: 'p:codex:1' });
};

test('round layout (page): both bots summoning pair up, one bot stays single, waiting is never running (happy-dom)', HARNESS_SKIP, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' }); C.handle({ type: 'replay_done' });
  assert.deepEqual([...C.ROUND_LAYOUTS], ['single', 'paired-by-summoner', 'paired-by-runner']);
  const R = (who, ...agents) => ({ who, agents });
  assert.equal(C.deriveRoundLayout([]), 'single');
  assert.equal(C.deriveRoundLayout([R('claude', 'claude', 'claude')]), 'single', 'two agents on one harness: no pair');
  assert.equal(C.deriveRoundLayout([R('claude', 'claude'), R('codex')]), 'single');
  assert.equal(C.deriveRoundLayout([R('claude', 'claude'), R('codex', 'codex')]), 'paired-by-summoner');
  assert.equal(C.deriveRoundLayout([R('claude', 'claude', 'codex')]), 'paired-by-runner');
  assert.equal(C.deriveRoundLayout([R('codex', 'claude'), R('codex', 'codex')]), 'paired-by-runner', 'the wake reply counts in the same round');
  assert.equal(C.deriveRoundLayout([R('claude', 'claude', 'codex'), R('codex', 'codex')]), 'paired-by-summoner');
  // the setter: one value from the list; a pair never goes back
  const anchor = doc.createElement('div');
  assert.equal(C.setRoundLayout(anchor, 'sideways'), false);
  assert.equal(C.setRoundLayout(anchor, 'paired-by-runner'), true);
  assert.equal(C.setRoundLayout(anchor, 'single'), false);
  assert.equal(C.setRoundLayout(anchor, 'paired-by-summoner'), true);
  assert.equal(C.setRoundLayout(anchor, 'paired-by-runner'), false);
  assert.equal(anchor.dataset.roundLayout, 'paired-by-summoner');

  // one bot, one agent: nothing changes
  C.handle({ type: 'user_echo', text: 'go' });
  C.handle({ type: 'room', speaker: 'claude', text: 'mine\n\nsummon: Task number 1. It goes on and on.', stream_id: 'p:claude:1' });
  sendAgent(C, agentMeta(1, 'claude'), 'working');
  assert.ok(!doc.querySelector('.round-pair'));
  assert.equal(doc.querySelector('.msg.user').dataset.roundLayout, 'single');
  // the other bot summons too: two columns, first summoner left
  C.handle({ type: 'room', speaker: 'codex', text: 'mine too\n\nsummon: Task number 3. It goes on and on.', stream_id: 'p:codex:1' });
  sendAgent(C, agentMeta(3, 'codex'), 'waiting');
  const pair = doc.querySelector('.round-pair');
  assert.ok(pair, 'paired');
  assert.deepEqual([...pair.querySelectorAll('.pair-col')].map(c => c.dataset.who), ['claude', 'codex']);
  assert.ok(pair.querySelector('.pair-col[data-who="claude"] .msg.claude'));
  assert.ok(pair.querySelector('.pair-col[data-who="codex"] .msg.agent[data-status="waiting"]'));
  assert.equal(pair.querySelector('.pair-head').textContent, '1 agent running: 1 from Claude · 1 waiting');
  assert.match(pair.querySelector('.pair-col[data-who="codex"] .agent-status').textContent, /waiting to start/);
  // a waiting agent starts; then they finish
  sendAgent(C, agentMeta(3, 'codex'), 'working');
  assert.equal(pair.querySelector('.pair-head').textContent, '2 agents running: 1 from Claude, 1 from Codex');
  sendAgent(C, agentMeta(1, 'claude'), 'done', 'Built it.');
  assert.equal(pair.querySelector('.pair-head').textContent, '1 agent running: 1 from Codex');
  sendAgent(C, agentMeta(3, 'codex'), 'failed', 'Broke.');
  assert.equal(pair.querySelector('.pair-head').textContent, '2 agents finished: 1 done, 1 failed');
  // the bots' follow-ups return to the normal column, after the pair
  C.handle({ type: 'room', speaker: 'claude', text: 'all done', stream_id: 'p:claude:2' });
  const last = doc.getElementById('transcript').lastElementChild;
  assert.ok(last.classList.contains('claude') && last.parentNode.id === 'transcript');
  // a new user message starts a new round: single again; the old pair stays
  C.handle({ type: 'user_echo', text: 'next' });
  assert.equal([...doc.querySelectorAll('.msg.user')].pop().dataset.roundLayout, 'single');
  assert.ok(doc.querySelector('.round-pair'));
});

test('round layout: a restored chat gets the same layout from the stored messages (happy-dom)', HARNESS_SKIP, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' }); C.handle({ type: 'replay_done' });
  const m = (n, w, st, x = {}) => ({ speaker: 'agent', text: 't', agent: { ...agentMeta(n, w, x), status: st, elapsed_s: 9 } });
  C.handle({ type: 'restore', entries: [
    { speaker: 'user', text: 'go' },
    { speaker: 'claude', text: 'a\nsummon: Task number 1. More.' },
    { speaker: 'codex', text: 'b\nsummon: Task number 3. More.' },
    m(1, 'claude', 'done'), m(3, 'codex', 'failed'),
  ] });
  assert.ok(doc.querySelector('.round-pair'));
  assert.equal(doc.querySelector('.pair-head').textContent, '2 agents finished: 1 done, 1 failed');
  // no strip for a round that was never live on this page
  assert.equal(doc.getElementById('pair-strip').hidden, true);
  // by-runner: one bot, agents on both harnesses; its reply once, above two columns
  C.handle({ type: 'clear_panes' });
  C.handle({ type: 'restore', entries: [
    { speaker: 'user', text: 'go' },
    { speaker: 'claude', text: 'a\nsummon: [ui] One.\nsummon: [logic] Two.' },
    { speaker: 'agent', text: 't', agent: { ...agentMeta(1, 'claude'), status: 'done', elapsed_s: 9 } },
    { speaker: 'agent', text: 't', agent: { ...agentMeta(2, 'claude', { cli: 'codex', label: 'GPT-6 Astra (high)' }), status: 'done', elapsed_s: 9 } },
  ] });
  assert.equal(doc.querySelector('.msg.user').dataset.roundLayout, 'paired-by-runner');
  const box = doc.querySelector('.replies.runner-pair');
  assert.deepEqual([...box.querySelectorAll('.pair-col')].map(c => [c.dataset.who, c.querySelectorAll('.msg.agent').length]), [['claude', 1], ['codex', 1]]);
  assert.equal(box.querySelector('.pair-head').textContent, '2 agents finished, all summoned by Claude: 2 done');
  assert.equal(doc.querySelectorAll('.msg.claude').length, 1, 'the summoning reply is there once');
  // a second summoner joins the round: columns by summoner replace the runner columns
  C.handle({ type: 'room', speaker: 'codex', text: 'c\nsummon: Task number 3. More.', stream_id: 'p:codex:1' });
  C.handle({ type: 'room', speaker: 'agent', text: 'x', stream_id: 'k', agent: agentMeta(3, 'codex') });
  assert.equal(doc.querySelector('.msg.user').dataset.roundLayout, 'paired-by-summoner');
  assert.ok(!doc.querySelector('.replies.runner-pair'));
  assert.equal(doc.querySelectorAll('.round-pair .msg.agent').length, 3);
});

test('brief rows, the quiet note and the detail card: open, close, focus back, copy keeps the brief (happy-dom)', HARNESS_SKIP, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' }); C.handle({ type: 'replay_done' });
  const brief = '[ui] Rebuild the results page so the charts sit beside the table.\nKeep the tokens.\nOutput: site/results/index.html';
  C.handle({ type: 'room', speaker: 'claude', text: `On it.\n\nsummon: ${brief}\n\n{"status": "continue", "next": "@codex", "summary": "s"}`, stream_id: 'p:claude:1' });
  const msg = doc.querySelector('.msg.claude');
  const row = msg.querySelector('.summon-row');
  assert.ok(row, 'the compact row');
  assert.equal(row.querySelector('.sr-kind').textContent, 'UI · Claude Opus');
  assert.equal(row.querySelector('.sr-title').textContent, 'Rebuild the results page so the charts sit beside the table.');
  assert.ok(!/Keep the tokens/.test(msg.querySelector('.body').textContent), 'the long brief is not in the reply');
  assert.match(msg.querySelector('.body').textContent, /On it\./, 'the bot\'s prose stays');
  assert.ok(!/"status"/.test(msg.querySelector('.body').textContent), 'the footer is not shown as JSON');
  assert.ok(msg.getAttribute('data-raw').includes('Keep the tokens'), 'copy hands back the whole text');
  // the system note is one quiet line
  C.handle({ type: 'room', speaker: 'system', text: `[Claude summoned a build agent — Claude Opus 5.5 (high) — with the brief: ${brief}]` });
  const note = doc.querySelector('.msg.summon-note');
  assert.equal(note.textContent, 'Claude summoned a build agent · Claude Opus 5.5 (high)');
  // detail card
  assert.equal(doc.getElementById('detail').hidden, true);
  sendAgent(C, agentMeta(1, 'claude', { brief }), 'working');
  row.focus();
  row.click();
  const box = doc.getElementById('detail');
  assert.equal(box.hidden, false);
  assert.equal(C.state.detailFor, row);
  assert.match(box.textContent, /Keep the tokens/);
  assert.match(box.querySelector('.dt-facts').textContent, /Claude Opus 5\.5 \(high\)/);
  assert.match(box.querySelector('.dt-facts').textContent, /site\/results\/index\.html/);
  assert.ok(!box.querySelector('.dt-report'), 'no report while it works');
  // it finishes: the open card gains the report
  sendAgent(C, agentMeta(1, 'claude', { brief }), 'done', 'All built.');
  assert.match(box.querySelector('.dt-report').textContent, /All built\./);
  // Esc closes and the row has focus again
  doc.dispatchEvent(new (doc.defaultView.KeyboardEvent)('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(box.hidden, true);
  assert.equal(C.state.detailFor, null);
  assert.equal(doc.activeElement, row);
  // the card's own title opens the same detail; the close button closes it
  doc.querySelector('.agent-title').click();
  assert.equal(box.hidden, false);
  box.querySelector('.dt-close').click();
  assert.equal(box.hidden, true);
  // the setter refuses anything that is not a row or a title
  assert.equal(C.setDetailFor(doc.body), false);
});

test('status strip: lanes follow the pair, one named mode, final tally stays until the owner acts (happy-dom)', HARNESS_SKIP, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' }); C.handle({ type: 'replay_done' });
  const strip = doc.getElementById('pair-strip');
  assert.deepEqual([...C.STRIP_MODES], ['hidden', 'expanded', 'collapsed']);
  assert.equal(C.setStripMode('collapsed'), false, 'a hidden strip never opens collapsed');
  assert.equal(C.setStripMode('minimised'), false);
  bothSummon(C);
  sendAgent(C, agentMeta(1, 'claude'), 'working');
  sendAgent(C, agentMeta(2, 'claude', { brief: 'Second one. Long.' }), 'working');
  sendAgent(C, agentMeta(3, 'codex'), 'waiting');
  assert.equal(strip.hidden, false);
  assert.equal(strip.dataset.mode, 'expanded');
  assert.equal(strip.querySelector('.ps-sentence').textContent, '2 agents running: 2 from Claude · 1 waiting');
  assert.deepEqual([...strip.querySelectorAll('.ps-lane')].map(l => l.dataset.who), ['claude', 'codex']);
  assert.deepEqual([...strip.querySelectorAll('.ps-lane[data-who="codex"] .ps-pill')].map(p => p.dataset.state), ['waiting']);
  assert.deepEqual([...strip.querySelectorAll('.ps-lane[data-who="claude"] .ps-pill')].map(p => p.dataset.state), ['running', 'running']);
  // more than three pills: "+N"
  for (let n = 4; n <= 6; n++) sendAgent(C, agentMeta(n, 'claude', { brief: `Extra ${n}. Long.` }), 'working');
  assert.equal(strip.querySelector('.ps-lane[data-who="claude"] .ps-more').textContent, '+2');
  // the chevron collapses to the one sentence, and opens again
  strip.querySelector('.ps-chev').click();
  assert.equal(strip.dataset.mode, 'collapsed');
  assert.ok(!strip.querySelector('.ps-lanes'));
  strip.querySelector('.ps-chev').click();
  assert.equal(strip.dataset.mode, 'expanded');
  // everything finishes: the tally stays, even through a tap on the strip itself
  for (const n of [1, 2, 4, 5, 6]) sendAgent(C, agentMeta(n, 'claude', n === 1 ? {} : { brief: n === 2 ? 'Second one. Long.' : `Extra ${n}. Long.` }), 'done', 'ok');
  sendAgent(C, agentMeta(3, 'codex'), 'cancelled', 'no');
  assert.equal(strip.hidden, false);
  assert.equal(strip.querySelector('.ps-sentence').textContent, '6 agents finished: 5 done, 1 cancelled');
  strip.dispatchEvent(new (doc.defaultView.Event)('pointerdown', { bubbles: true }));
  assert.equal(strip.hidden, false, 'a tap on the strip is not "away"');
  // the owner acts elsewhere: it goes
  doc.dispatchEvent(new (doc.defaultView.Event)('wheel', { bubbles: true }));
  assert.equal(strip.hidden, true);
  assert.ok(doc.querySelector('.round-pair'), 'the stacked record stays in the chat');
});

test('hash routing: opening/switching a chat writes #/chat/<id>; a hashed link restores it; unknown ids fall back',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, C, wsUrls } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const projects = active => ({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
    projects: [{
      id: 'p1', title: 'P', active: true, session_count: 2,
      sessions: [
        { session_id: 'sidA', title: 'Chat A', updated_at: new Date().toISOString(), active: active === 'sidA' },
        { session_id: 'sidB', title: 'Chat B', updated_at: new Date().toISOString(), active: active === 'sidB' },
      ],
    }],
  });
  // the open chat is reflected in the URL as soon as it is known
  C.handle(projects('sidA'));
  assert.equal(C.state.currentSid, 'sidA');
  assert.equal(w.location.hash, '#/chat/sidA', 'the open chat is written to the URL');
  // switching writes the target id immediately (before the server reconciles)
  C.switchTo('sidB');
  assert.equal(w.location.hash, '#/chat/sidB', 'switching updates the URL');
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=sidB$/, 'switching reattaches to the target chat');
  // B's bridge answers: attach hello + history replay ending at replay_done
  C.handle({ type: 'hello', bridge_id: 'b2' });
  C.handle(projects('sidB'));
  C.handle({ type: 'replay_done' });
  assert.equal(C.state.currentSid, 'sidB');
  assert.equal(w.location.hash, '#/chat/sidB');

  // a hashchange to a known id (pasted link / back button) navigates to it
  w.location.hash = '#/chat/sidA';
  w.dispatchEvent(new w.Event('hashchange'));
  await new Promise(r => setTimeout(r, 5));
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=sidA$/, 'a known hashed id reattaches to that chat');
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle(projects('sidA'));
  C.handle({ type: 'replay_done' });

  // an unknown id is ASKED OF THE SERVER (the sidebar lists only recent
  // chats, so the client no longer pre-judges): the server refuses with
  // route_error, and the next projects event corrects the URL — without the
  // client re-asking for the refused id (no toast loop)
  const n = wsUrls.length;
  w.location.hash = '#/chat/does-not-exist';
  w.dispatchEvent(new w.Event('hashchange'));
  await new Promise(r => setTimeout(r, 5));
  assert.equal(wsUrls.length, n + 1, 'the unknown id is attempted against the server');
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=does-not-exist$/);
  C.handle({ type: 'route_error', error: 'chat not found' });
  assert.equal(w.location.hash, '#/chat/sidA', 'the refused id leaves the URL at once');
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle(projects('sidA'));
  C.handle({ type: 'replay_done' });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(w.location.hash, '#/chat/sidA', 'the URL falls back to the current chat');
  assert.equal(wsUrls.length, n + 1, 'the refused id is not re-asked');
});

test('hash routing: a link opened straight to #/chat/<id> restores that chat once the session list arrives',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, C, wsUrls } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  // the hash is present before any 'projects' event (deep link that raced the
  // boot connect): the attached bridge's chat is sidA, but the URL asks for
  // sidB — the first session list must route to the hashed chat
  w.location.hash = '#/chat/sidB';
  C.handle({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
    projects: [{
      id: 'p1', title: 'P', active: true, session_count: 2,
      sessions: [
        { session_id: 'sidA', title: 'Chat A', updated_at: new Date().toISOString(), active: true },
        { session_id: 'sidB', title: 'Chat B', updated_at: new Date().toISOString(), active: false },
      ],
    }],
  });
  await new Promise(r => setTimeout(r, 5));
  assert.match(wsUrls[wsUrls.length - 1], /\/ws\?chat=sidB$/,
    'the hashed chat is attached, not the default-active one');
  assert.equal(w.location.hash, '#/chat/sidB', 'the requested hash is preserved, not overwritten');
});

test('hash routing: a server-side switch (/new, /delete) wins over the stale hash — no snap-back to the old chat',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, wsUrls } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const projects = sessions => ({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
    projects: [{
      id: 'p1', title: 'P', active: true, session_count: sessions.length,
      sessions: sessions.map(([sid, active]) =>
        ({ session_id: sid, title: sid, updated_at: new Date().toISOString(), active })),
    }],
  });
  C.handle(projects([['sidA', true]]));
  assert.equal(w.location.hash, '#/chat/sidA');

  // the user runs /new: this tab's bridge activates a fresh session while the
  // URL still names the old one — the stale hash must NOT switch back
  const n = wsUrls.length;
  C.handle(projects([['sidA', false], ['sidNEW', true]]));
  assert.equal(wsUrls.length, n, 'the stale hash triggers no reattach back to the old chat');
  assert.equal(C.state.currentSid, 'sidNEW', 'the new chat stays current');
  assert.equal(w.location.hash, '#/chat/sidNEW', 'the URL follows the server-side switch');

  // the user runs /delete on a chat the URL once named: its id vanishing from
  // the list is not a broken deep link — no "chat not found" toast
  w.location.hash = '#/chat/sidNEW';
  C.handle(projects([['sidNEW', false], ['sidNEXT', true]]));
  assert.equal(w.location.hash, '#/chat/sidNEXT');
  const toastEl = doc.getElementById('toast');
  assert.ok(!toastEl || !/chat not found/.test(toastEl.textContent || ''),
    'no not-found toast for a server-side switch');
});

// ------------------------------------------------------------ served files

test('/files serves workspace artifacts auth-gated, refuses dot-segments and traversal', async () => {
  const s = await startServer();
  try {
    fs.mkdirSync(path.join(s.root, 'projects', 'demo', 'artifacts'), { recursive: true });
    fs.writeFileSync(path.join(s.root, 'projects', 'demo', 'artifacts', 'plot.html'), '<h1>plot</h1>');
    fs.mkdirSync(path.join(s.root, '.botference'), { recursive: true });
    fs.writeFileSync(path.join(s.root, '.botference', 'secret.txt'), 'nope');

    const ok = await fetch(`${s.base}/files/projects/demo/artifacts/plot.html`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get('content-type'), /text\/html/);
    assert.equal(await ok.text(), '<h1>plot</h1>');

    // hidden dirs (secrets, .git) are never reachable
    assert.equal((await fetch(`${s.base}/files/.botference/secret.txt`)).status, 403);
    // encoded traversal cannot escape the workspace root (fetch normalizes
    // the path before sending, so this arrives as a non-/files route — either
    // way nothing outside the root may ever be served)
    fs.writeFileSync(path.join(s.root, '..', 'council-outside.txt'), 'outside');
    const trav = await fetch(`${s.base}/files/%2e%2e/council-outside.txt`);
    assert.notEqual(trav.status, 200, 'traversal must not serve content');
    fs.rmSync(path.join(s.root, '..', 'council-outside.txt'), { force: true });
    // missing files are a plain 404
    assert.equal((await fetch(`${s.base}/files/projects/none.html`)).status, 404);
  } finally { s.stop(); }
});

test('/files requires auth on a hosted server', async () => {
  const s = await startServer({ hosted: true });
  try {
    fs.writeFileSync(path.join(s.root, 'note.md'), 'private');
    const r = await fetch(`${s.base}/files/note.md`, { redirect: 'manual' });
    assert.notEqual(r.status, 200, 'unauthenticated /files must not serve content');
  } finally { s.stop(); }
});

// ------------------------------------------------------- billing (API keys)
// Per-agent auth for the CLIs the bridges spawn: the modes are this server's
// own (workspace state), the KEYS are the ones Discuss stores (one paste, both
// products). What a mode DOES is only ever visible in the environment a bridge
// child was handed, so that is what these assert — the fake bridge appends the
// auth variables it was given to <rx>.env, one JSON object per spawn.
//
// Every key here is an obvious fixture; startServer strips the real ones out
// of the environment it passes on, and points BOTFERENCE_SECRETS_DIR at a
// throwaway directory, so no real credential is ever read, written or logged.
const CLAUDE_KEY = 'sk-ant-api-TEST';
const CODEX_KEY = 'sk-openai-TEST';
const PROXY = { 'x-forwarded-for': '203.0.113.9' };   // what a tunnel stamps

// Attach a tab to a chat nothing is driving yet: that spawns a NEW bridge,
// which is the only moment a billing change can take effect. Returns the auth
// environment that child was handed.
async function newBridgeEnv(s, sid) {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const before = s.spawnEnvs().length;
  const c = await wsConnect({ host: '127.0.0.1', port: s.port, path: `/ws?chat=${sid}` });
  try {
    await c.next(e => e.type === 'hello');
    const deadline = Date.now() + 5000;
    while (s.spawnEnvs().length <= before) {
      if (Date.now() > deadline) throw new Error('no new bridge env recorded');
      await new Promise(r => setTimeout(r, 25));
    }
  } finally { c.close(); }
  return s.spawnEnvs()[before];
}

test('billing: a fresh council holds no key, defaults both agents to auto, and reports the codex asymmetry', async () => {
  const s = await startServer();
  try {
    const r = await fetch(`${s.base}/keys`);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.claude, 'unset');
    assert.equal(j.codex, 'unset');
    assert.deepEqual(j.modes, { claude: 'auto', codex: 'auto' });
    // documented, never enforced: claude's env key beats its login, codex's
    // stored ChatGPT login beats the env key (forcing it would mean
    // `codex login --with-api-key`, which is the user's call)
    assert.deepEqual(j.overrides_login, { claude: true, codex: false });
    assert.equal(j.local, true, 'a direct loopback request is the local machine');
    // the boot bridge got no auth variables at all — not even an empty one
    const first = s.spawnEnvs()[0];
    assert.deepEqual(first, {}, 'auto with no stored key hands the bridge nothing');
  } finally { s.stop(); }
});

test('billing: a stored key reaches the next bridge and is never handed back — 0600 storage, "set" is all the API says', async () => {
  const s = await startServer();
  try {
    const w = await post(s.base, '/keys', { agent: 'claude', key: CLAUDE_KEY });
    assert.equal(w.status, 200);
    const body = await w.text();
    assert.ok(!body.includes(CLAUDE_KEY), 'the response never echoes the key back');
    assert.match(body, /"claude":"set"/);
    // a billing change retires idle bridges on the spot (their chats resume
    // on the next turn), so the answer is 'now' unless one is mid-turn
    assert.equal(JSON.parse(body).applies, 'now');

    const st = await (await fetch(`${s.base}/keys`)).json();
    assert.equal(st.claude, 'set');
    assert.equal(st.codex, 'unset');
    assert.ok(!JSON.stringify(st).includes(CLAUDE_KEY), 'status carries no key material');

    // stored on disk, readable by nobody else
    assert.equal(fs.statSync(s.keysFile).mode & 0o777, 0o600);

    // auto + a stored key: the next bridge bills the key
    const env = await newBridgeEnv(s, 'keysid01');
    assert.deepEqual(env, { ANTHROPIC_API_KEY: CLAUDE_KEY },
      'the key, and nothing else that could answer the same question');
  } finally { s.stop(); }
});

test('billing: a pasted key is stripped of invisible freight, and a double-paste is refused', async () => {
  const s = await startServer();
  try {
    // zero-width space + BOM + a line wrap — what a copy off a web console
    // actually delivers ("Invalid X-Api-Key header value … U+200B at
    // character 12" is the API error this prevents)
    const dirty = ` ${CLAUDE_KEY.slice(0, 12)}​${CLAUDE_KEY.slice(12)}﻿\n`;
    const w = await post(s.base, '/keys', { agent: 'claude', key: dirty });
    assert.equal(w.status, 200);
    const env = await newBridgeEnv(s, 'cleanpaste1');
    assert.deepEqual(env, { ANTHROPIC_API_KEY: CLAUDE_KEY },
      'the bridge gets the clean key, not the paste');

    // the same key pasted twice concatenates into one long string — refused
    const twice = await post(s.base, '/keys', { agent: 'claude', key: CLAUDE_KEY + CLAUDE_KEY });
    assert.equal(twice.status, 400);
    assert.match(await twice.text(), /two keys/);
  } finally { s.stop(); }
});

test('billing: subscription mode wins over a key AND over what the server itself inherited', async () => {
  // the server is started the way a LaunchAgent or a login shell would start
  // it — with auth variables already in its environment
  const s = await startServer({
    env: {
      ANTHROPIC_API_KEY: 'sk-ant-api-TEST-INHERITED',
      ANTHROPIC_AUTH_TOKEN: 'TEST-INHERITED-TOKEN',
      CLAUDE_CODE_USE_BEDROCK: '1',
      OPENAI_API_KEY: 'sk-openai-TEST-INHERITED',
      CODEX_API_KEY: 'sk-codex-TEST-INHERITED',
    },
  });
  try {
    // auto, nothing stored: an inherited key is not an answer the user chose
    assert.deepEqual(s.spawnEnvs()[0], {},
      'auto with no stored key deletes the inherited key and its siblings');

    // store both keys, then put both agents on the subscription
    await post(s.base, '/keys', { agent: 'claude', key: CLAUDE_KEY });
    await post(s.base, '/keys', { agent: 'codex', key: CODEX_KEY });
    for (const agent of ['claude', 'codex']) {
      const r = await post(s.base, '/key-mode', { agent, mode: 'subscription' });
      assert.equal(r.status, 200);
      const j = await r.json();
      assert.equal(j.modes[agent], 'subscription');
      assert.ok(!JSON.stringify(j).includes(CLAUDE_KEY) && !JSON.stringify(j).includes(CODEX_KEY));
    }
    const env = await newBridgeEnv(s, 'subsid01');
    assert.deepEqual(env, {},
      'subscription clears the key and every sibling — absent, never empty');
    // the mode is the council's own state, not the shared secrets file
    assert.deepEqual(JSON.parse(fs.readFileSync(s.modesFile, 'utf8')).modes,
      { claude: 'subscription', codex: 'subscription' });
    assert.ok(!fs.readFileSync(s.modesFile, 'utf8').includes(CLAUDE_KEY),
      'no key material in the mode file');
  } finally { s.stop(); }
});

test('billing: "key" mode with nothing stored is refused; codex mode "key" hands the key over without forcing a login', async () => {
  const s = await startServer();
  try {
    const bad = await post(s.base, '/key-mode', { agent: 'claude', mode: 'key' });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /no claude key saved/);
    assert.equal((await (await fetch(`${s.base}/keys`)).json()).modes.claude, 'auto',
      'the refused switch left the mode alone');
    // an unknown agent or mode is refused the same way
    assert.equal((await post(s.base, '/key-mode', { agent: 'gemini', mode: 'auto' })).status, 400);
    assert.equal((await post(s.base, '/key-mode', { agent: 'claude', mode: 'always' })).status, 400);
    assert.equal((await post(s.base, '/keys', { agent: 'claude', key: '   ' })).status, 400);

    await post(s.base, '/keys', { agent: 'codex', key: CODEX_KEY });
    assert.equal((await post(s.base, '/key-mode', { agent: 'codex', mode: 'key' })).status, 200);
    const env = await newBridgeEnv(s, 'codexsid1');
    // OPENAI_API_KEY is offered and CODEX_* siblings are cleared; nothing here
    // ever writes forced_login_method or runs `codex login` — a stored ChatGPT
    // login still wins, which is why the UI calls the key a fallback
    assert.deepEqual(env, { OPENAI_API_KEY: CODEX_KEY });
  } finally { s.stop(); }
});

test('billing: removing a key unsets it and releases a mode stranded on "key"', async () => {
  const s = await startServer();
  try {
    await post(s.base, '/keys', { agent: 'claude', key: CLAUDE_KEY });
    await post(s.base, '/key-mode', { agent: 'claude', mode: 'key' });
    const r = await post(s.base, '/keys/remove', { agent: 'claude' });
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.removed, true);
    assert.equal(j.claude, 'unset');
    assert.equal(j.modes.claude, 'auto', '"key" with no key would be a lie — back to auto');
    // the key really left the file, and a second removal is honest about it
    assert.ok(!fs.readFileSync(s.keysFile, 'utf8').includes(CLAUDE_KEY));
    assert.equal((await (await post(s.base, '/keys/remove', { agent: 'claude' })).json()).removed, false);
    assert.deepEqual(await newBridgeEnv(s, 'gonesid01'), {});
  } finally { s.stop(); }
});

test('billing: flipping a switch retires idle bridges — the next turn already bills the new mode', async () => {
  const s = await startServer({ env: { ANTHROPIC_API_KEY: 'sk-ant-api-INHERITED' } });
  try {
    await post(s.base, '/keys', { agent: 'claude', key: CLAUDE_KEY });
    await post(s.base, '/key-mode', { agent: 'claude', mode: 'key' });
    const env1 = await newBridgeEnv(s, 'retire001');
    assert.equal(env1.ANTHROPIC_API_KEY, CLAUDE_KEY);
    // the key "wears out"; the reader flips to subscription — no remove, no
    // restart, no new tab. The bridge may still be mid-boot (busy) for a
    // moment, so retry the flip until it lands on an idle bridge.
    let r = null;
    const deadline = Date.now() + 5000;
    do {
      r = await (await post(s.base, '/key-mode', { agent: 'claude', mode: 'subscription' })).json();
      if (r.applies === 'now') break;
      await new Promise(x => setTimeout(x, 50));
    } while (Date.now() < deadline);
    assert.equal(r.applies, 'now', 'the idle bridge was retired by the flip');
    const env2 = await newBridgeEnv(s, 'retire001');
    assert.equal(env2.ANTHROPIC_API_KEY, undefined,
      'the respawned bridge bills the subscription — the dead key is gone');
  } finally { s.stop(); }
});

test('billing: a chat on screen whose bots a switch stopped is told so in one line, follows its reopened chat, and loses no message', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  const c = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=watch001' });
  t.after(() => c.close());
  const hello = await c.next(e => e.type === 'hello');
  await c.next(e => e.type === 'room' && e.text === 'echo: /resume watch001', 8000);
  await c.next(e => e.type === 'ready');
  const spawned = s.spawnEnvs().length;
  const r = await (await post(s.base, '/key-mode', { agent: 'codex', mode: 'subscription' })).json();
  assert.equal(r.applies, 'now', 'nothing is left running on the old billing');
  const stop = await c.next(e => e.type === 'bots_stopped');
  assert.equal(stop.text,
    "Codex's billing changed, so Claude and Codex were stopped in this chat for the change to take effect. "
    + 'They start again with your next message.');
  assert.notEqual(stop.bridge_id, hello.bridge_id, 'the tab is moved to the reopened chat');
  assert.equal(stop.resuming, true);
  // a message sent while the chat is still being reopened waits for it
  const sent = await (await post(s.base, '/input', { text: 'after-switch', bridge: stop.bridge_id })).json();
  assert.equal(sent.ok, true);
  await c.next(e => e.type === 'room' && e.text === 'echo: after-switch', 8000);
  const tail = c.events.slice(c.events.indexOf(stop));
  const at = pred => tail.findIndex(pred);
  const note = at(e => e.type === 'room' && e.speaker === 'system' && e.text === stop.text);
  const ready = at((e, i) => e.type === 'ready' && i > note);
  const echo = at(e => e.type === 'user_echo' && e.text === 'after-switch');
  assert.ok(note > 0, 'the reopened chat says it too, so a reload keeps the line');
  assert.ok(note < ready && ready < echo, 'the line lands with the redrawn chat; the message after it, not wiped by it');
  assert.equal(s.spawnEnvs().length, spawned + 1, 'one new bot process, under the new billing');
  assert.match(fs.readFileSync(s.rx, 'utf8'), /^\/resume watch001$(?:[\s\S]*^\/resume watch001$)/m, 'the same chat was reopened');
  // a reload of the chat replays the line
  const d = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=watch001' });
  t.after(() => d.close());
  await d.next(e => e.type === 'replay_done');
  assert.equal(d.events.filter(e => e.type === 'room' && e.text === stop.text).length, 1);
});

test('billing: a stopped chat on the page — one line, the new bridge named in later posts, redrawn without a blank (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C, transcript, posts } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'user_echo', text: 'plan the trip' });
  C.handle({ type: 'room', speaker: 'claude', text: 'Here is a plan' });
  C.handle({ type: 'ready' });
  const text = "Claude's billing changed, so Claude and Codex were stopped in this chat for the change to take effect. They start again with your next message.";
  C.handle({ type: 'bots_stopped', text, bridge_id: 'b2', resuming: true });
  assert.match(transcript.textContent, /Claude and Codex were stopped in this chat/, 'said at once');
  assert.equal(C.state.bridgeId, 'b2');
  // the reopened chat is drawn offscreen: never a blank moment
  C.handle({ type: 'clear_panes' });
  assert.match(transcript.textContent, /Here is a plan/, 'the chat stays on screen while it is reopened');
  C.handle({ type: 'restore', entries: [{ speaker: 'user', text: 'plan the trip' }, { speaker: 'claude', text: 'Here is a plan' }] });
  C.handle({ type: 'room', speaker: 'system', text });
  C.handle({ type: 'ready' });
  assert.match(transcript.textContent, /Here is a plan/);
  assert.equal(transcript.textContent.split('were stopped in this chat').length - 1, 1, 'the line shows once');
  posts.length = 0;
  await C.sendInput('carry on');
  assert.equal(posts[0].body.bridge, 'b2', 'the next message goes to the reopened chat');
});

test('billing: keys never cross the tunnel — a proxied write is refused, the switch and the status are not', async () => {
  const s = await startServer();
  try {
    for (const url of ['/keys', '/keys/remove']) {
      const r = await post(s.base, url, { agent: 'claude', key: CLAUDE_KEY }, PROXY);
      assert.equal(r.status, 403, `${url} refuses a forwarded request`);
      assert.match((await r.json()).error, /can only be set from the machine/);
    }
    assert.equal((await (await fetch(`${s.base}/keys`)).json()).claude, 'unset',
      'the refused write stored nothing');
    // status still answers a remote reader — and tells the UI to hide the
    // fields and say where keys can be added instead
    const remote = await fetch(`${s.base}/keys`, { headers: PROXY });
    assert.equal(remote.status, 200);
    assert.equal((await remote.json()).local, false);
    // a MODE is a preference, not a secret: switchable from the phone
    const m = await post(s.base, '/key-mode', { agent: 'claude', mode: 'subscription' }, PROXY);
    assert.equal(m.status, 200);
    assert.equal((await m.json()).modes.claude, 'subscription');
  } finally { s.stop(); }
});

test('billing: keys are gated like everything else on a hosted server', async () => {
  const s = await startServer({ hosted: true });
  try {
    assert.equal((await fetch(`${s.base}/keys`)).status, 401);
    const w = await post(s.base, '/keys', { agent: 'claude', key: CLAUDE_KEY });
    assert.equal(w.status, 401);
    const auth = { authorization: 'Basic ' + Buffer.from('x:test-pw').toString('base64') };
    assert.equal((await fetch(`${s.base}/keys`, { headers: auth })).status, 200);
  } finally { s.stop(); }
});

test('composer @-menu: typing @cl mid-sentence offers @claude with its mark; accepting splices the handle in',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc } = await mkHarness(t);
  const input = doc.getElementById('input');
  const menu = doc.getElementById('complete');

  const typeTo = (text, caret = text.length) => {
    input.value = text;
    input.selectionStart = input.selectionEnd = caret;
    input.dispatchEvent(new doc.defaultView.Event('input', { bubbles: true }));
  };

  // mid-sentence fragment opens the menu with agent rows
  typeTo('route the spreadsheet work to @cl');
  assert.equal(menu.hidden, false, 'the menu opened mid-sentence');
  const row = menu.querySelector('.opt.mention');
  assert.ok(row, 'mention rows, not command completions');
  assert.match(row.textContent, /@claude/);
  assert.ok(row.querySelector('.avatar'), 'the agent wears its logomark');

  // accepting splices just the handle — the sentence survives
  row.dispatchEvent(new doc.defaultView.Event('mousedown', { bubbles: true }));
  assert.equal(input.value, 'route the spreadsheet work to @claude ');

  // a literal @ in prose is left alone (no start-of-word trigger)
  typeTo('mail me at angadh@qmul');
  assert.equal(menu.hidden, true, 'user@host never opens the menu');

  // bare @ offers the whole roster
  typeTo('hand this over: @');
  assert.equal(menu.querySelectorAll('.opt.mention').length, 3, '@claude, @codex, @all');
});

test('billing panel: per-agent switch, key fields only on the local machine, honest about when it applies',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, posts } = await mkHarness(t);
  const panel = doc.getElementById('billing');
  assert.ok(panel, 'the agents panel has a billing section');

  // on the machine the server runs on: the switch AND the key fields
  C.setKeyInfo({
    ok: true, claude: 'set', codex: 'unset',
    modes: { claude: 'auto', codex: 'auto' },
    overrides_login: { claude: true, codex: false }, local: true,
  });
  const claude = panel.querySelector('.bill-row[data-agent="claude"]');
  assert.match(claude.textContent, /key saved/);
  assert.match(claude.querySelector('.bill-eff').textContent, /bills the API key/,
    'auto with a saved key resolves to the key — the same rule Claude Code uses');
  assert.equal(claude.querySelector('[data-bill="claude"][data-mode="auto"]').getAttribute('aria-pressed'), 'true');
  assert.ok(claude.querySelector('input[data-key="claude"]'), 'a key field, because this is the local machine');
  assert.ok(claude.querySelector('[data-rm="claude"]'), 'a saved key can be removed');

  const codex = panel.querySelector('.bill-row[data-agent="codex"]');
  assert.match(codex.querySelector('.bill-eff').textContent, /bills the subscription/);
  assert.ok(codex.querySelector('[data-bill="codex"][data-mode="key"]').hasAttribute('disabled'),
    'no key saved, so "API key" is not a position you can pick');
  assert.ok(!codex.querySelector('[data-rm="codex"]'), 'nothing to remove');
  assert.match(panel.textContent, /Applies to agents started from now on/,
    'the panel says a running chat keeps the billing it started with');

  // switching mode posts the preference; typing a key posts it once and does
  // not leave it sitting in the DOM
  posts.length = 0;
  claude.querySelector('[data-bill="claude"][data-mode="subscription"]').click();
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(posts[0], { url: '/key-mode', body: { agent: 'claude', mode: 'subscription' } });
  const input = panel.querySelector('input[data-key="claude"]');
  input.value = 'sk-ant-api-TEST';
  panel.querySelector('[data-save="claude"]').click();
  await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(posts[1], { url: '/keys', body: { agent: 'claude', key: 'sk-ant-api-TEST' } });
  assert.equal(input.value, '', 'the field is cleared the moment it is sent');

  // codex asymmetry, said out loud where it applies
  C.setKeyInfo({
    ok: true, claude: 'unset', codex: 'set',
    modes: { claude: 'auto', codex: 'key' },
    overrides_login: { claude: true, codex: false }, local: true,
  });
  assert.match(panel.querySelector('.bill-row[data-agent="codex"] .bill-caveat').textContent,
    /only falls back to the key when it is not logged in/);

  // through the tunnel: the switch still works, the key fields are gone, and
  // the panel says where a key can be added instead
  C.setKeyInfo({
    ok: true, claude: 'set', codex: 'unset',
    modes: { claude: 'auto', codex: 'auto' },
    overrides_login: { claude: true, codex: false }, local: false,
  });
  assert.equal(panel.querySelectorAll('input[data-key]').length, 0, 'no key field over the tunnel');
  assert.ok(panel.querySelector('[data-bill="claude"]'), 'the mode switch is still there');
  assert.match(panel.textContent, /Add keys from the Mac the server runs on/);
});

// ------------------------------------------------------------- tasks panel

const TASKS_V1 = 'Plan:\n\n- [ ] Pull the dataset\n- [ ] Rebuild the deflator\n- [ ] Redraw figure 3';
const TASKS_V2 = 'Revised plan:\n\n- [x] Pull the dataset\n- [ ] Rebuild the deflator\n- [ ] Redraw figure 3\n- [ ] Re-run the regression';
const panelItems = doc => [...doc.querySelectorAll('#tasks-body li.md-task .md-tasktext')]
  .map(s => s.textContent.trim());
const panelBoxes = doc => [...doc.querySelectorAll('#tasks-body input.task-box')];
const chipsOf = el => [...el.querySelectorAll('.task-chip')].filter(c => !c.hasAttribute('hidden'));
const WIDE_CSS = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'style.css'), 'utf8');

test('tasks: a bot\'s list leaves the message body, a quiet chip stands in, the panel holds the list',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  const sec = doc.getElementById('tasks-sec');
  assert.equal(sec.hasAttribute('hidden'), true, 'no list in the chat: no section');
  // caught once by looking at a screenshot: the section's own `display: flex`
  // outranks the UA's [hidden] rule, so "hidden" rendered as an empty box
  assert.match(WIDE_CSS, /#tasks-sec\[hidden\][^{]*\{[^}]*display:\s*none/,
    'hidden must actually be invisible — [hidden] needs an explicit display:none here');

  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  const msg = doc.querySelector('.msg.claude');
  assert.equal(msg.querySelectorAll('input, ul, ol, li').length, 0, 'no checklist inside the message');
  assert.match(msg.querySelector('.body').textContent, /Plan:/, 'the prose around the list stays');
  const chips = chipsOf(msg);
  assert.equal(chips.length, 1, 'one chip');
  assert.equal(chips[0].textContent, 'Tasks updated · 3 new · 3 open');
  assert.equal(sec.hasAttribute('hidden'), false, 'the list is in the panel');
  assert.deepEqual(panelItems(doc), ['Pull the dataset', 'Rebuild the deflator', 'Redraw figure 3']);
  assert.match(doc.getElementById('tasks-meta').textContent, /0\/3 done/);
  assert.doesNotMatch(doc.getElementById('tasks-meta').textContent, /from /, 'no per-bot attribution');

  // a message that was ONLY a list becomes just the chip
  C.handle({ type: 'room', speaker: 'codex', text: '- [ ] Write the changelog' });
  const only = doc.querySelector('.msg.codex .body');
  assert.equal([...only.childNodes].filter(n => !(n.hidden)).length, 1);
  assert.equal(only.querySelector('.task-chip').textContent, 'Tasks updated · 1 new · 4 open');

  // prose in between must not disturb it
  C.handle({ type: 'room', speaker: 'codex', text: 'Agreed, starting on the deflator.' });
  assert.equal(panelItems(doc).length, 4);
});

test('tasks: a list that changes nothing gets no chip (and a bubble with nothing else in it goes away)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  // codex repeats the very same list, with a different case and a full stop
  C.handle({ type: 'room', speaker: 'codex', text:
    '- [ ] pull the DATASET.\n- [ ] Rebuild  the deflator\n- [ ] Redraw figure 3!' });
  const cx = doc.querySelector('.msg.codex');
  assert.equal(chipsOf(cx).length, 0, 'nothing changed: no chip');
  assert.ok(cx.classList.contains('task-void'), 'a message with nothing left in it is not drawn');
  assert.match(WIDE_CSS, /\.msg\.task-void\s*\{\s*display:\s*none/);
  // with prose it stays, still without a chip
  C.handle({ type: 'room', speaker: 'codex', text: 'Still the same plan.\n\n- [ ] Pull the dataset' });
  const cx2 = [...doc.querySelectorAll('.msg.codex')].pop();
  assert.equal(chipsOf(cx2).length, 0);
  assert.equal(cx2.classList.contains('task-void'), false);
  assert.match(cx2.querySelector('.body').textContent, /Still the same plan/);
  assert.equal(panelItems(doc).length, 3, 'and the panel did not grow');
});

test('tasks: two bots\' lists merge into ONE list — first-seen order, a newer [x] ticks, no per-bot sections',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: '- [ ] Pull the dataset\n- [ ] Rebuild the deflator' });
  C.handle({ type: 'room', speaker: 'codex', text:
    'My list:\n- [ ] Rebuild the deflator\n- [x] Pull the dataset\n- [ ] Redraw figure 3' });
  assert.equal(doc.querySelectorAll('#tasks-body ul').length, 1, 'one list, not one per bot');
  assert.deepEqual(panelItems(doc), ['Pull the dataset', 'Rebuild the deflator', 'Redraw figure 3'],
    'first-seen order; the item both listed appears once');
  assert.deepEqual(panelBoxes(doc).map(b => b.checked), [true, false, false], 'codex\'s [x] ticked claude\'s item');
  assert.equal(chipsOf(doc.querySelector('.msg.codex'))[0].textContent,
    'Tasks updated · 1 new · 1 done · 2 open');

  // codex's later, complete list leaves out claude's item — which is NOT codex's to drop
  C.handle({ type: 'room', speaker: 'codex', text: '- [ ] Redraw figure 3\n- [ ] Re-run the regression' });
  assert.deepEqual(panelItems(doc),
    ['Pull the dataset', 'Rebuild the deflator', 'Redraw figure 3', 'Re-run the regression'],
    'claude\'s items survive; codex\'s own omissions are dropped only if codex introduced them');
  // a bot's stale [ ] never re-opens finished work
  C.handle({ type: 'room', speaker: 'claude', text: '- [ ] Pull the dataset\n- [ ] Rebuild the deflator' });
  assert.deepEqual(panelBoxes(doc).map(b => b.checked), [true, false, false, false]);
});

test('tasks: the merge rule, pure — normalising, removal by the introducing bot only, owner events',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await mkHarness(t);
  const it = (text, done = false) => ({ text, done });
  assert.equal(C.taskKey('  Fix  the **Deflator**. '), 'fix the deflator');
  assert.equal(C.taskKey('Fix the deflator!?'), 'fix the deflator');
  const m = C.mergeTaskLists([
    { by: 'claude', items: [it('A'), it('B')] },
    { by: 'codex', items: [it('B'), it('C')] },
    { by: 'claude', items: [it('A')] },        // claude's complete list: B was claude's, so B goes
    { by: 'codex', items: [it('C', true)] },   // codex's complete list: A is not codex's, so A stays
  ], {});
  assert.deepEqual(Array.from(m.items.map(i => `${i.key}:${i.done}:${i.by}`)), ['a:false:claude', 'c:true:codex']);
  assert.deepEqual(Array.from(m.deltas.map(d => `${d.added}/${d.ticked}/${d.dropped}`)),
    ['2/0/0', '1/0/0', '0/0/1', '0/1/0']);
  // the owner: a removed item stays removed; a tick holds until a later bot [x]
  const o = C.mergeTaskLists([
    { by: 'claude', items: [it('A'), it('B')] },
    { by: 'claude', items: [it('A'), it('B'), it('C')] },
  ], { ev: { a: { done: true, after: 1 } }, gone: { b: 1 } });
  assert.deepEqual(Array.from(o.items.map(i => `${i.key}:${i.done}`)), ['a:true', 'c:false']);
  const o2 = C.mergeTaskLists([
    { by: 'claude', items: [it('A')] },
    { by: 'claude', items: [it('A', true)] },
  ], { ev: { a: { done: false, after: 1 } } });
  assert.equal(o2.items[0].done, true, 'a bot\'s [x] issued AFTER the owner\'s untick wins');
});

test('tasks: the owner\'s ticks are kept — across re-issues, in the panel and the mirror, and the bots are told',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  const p = panelBoxes(doc)[1];
  p.checked = true;
  p.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.deepEqual(panelBoxes(doc).map(b => b.checked), [false, true, false]);
  assert.match(doc.getElementById('tasks-meta').textContent, /1\/3 done/);
  assert.ok(posts.some(x => /\/tick/.test(x.url) && x.body.checked === true && /deflator/.test(x.body.text)),
    'the tick reaches the controller, which tells the bots');
  // a bot re-issues the list with that item still open: the tick is kept
  C.handle({ type: 'room', speaker: 'codex', text: TASKS_V1 });
  assert.deepEqual(panelBoxes(doc).map(b => b.checked), [false, true, false]);
  // …and it is written down per conversation
  const store = JSON.parse(w.localStorage.getItem('council-task-conv'));
  assert.equal(store[''].ev['rebuild the deflator'].done, true);

  // the owner removes an item: it leaves, and a later re-issue does not bring it back
  doc.querySelector('#tasks-body li.md-task .task-x').dispatchEvent(new w.Event('click', { bubbles: true }));
  assert.deepEqual(panelItems(doc), ['Rebuild the deflator', 'Redraw figure 3']);
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  assert.deepEqual(panelItems(doc), ['Rebuild the deflator', 'Redraw figure 3']);
});

test('tasks: the bracketed number counts what changed while the panel was not in view, and opening the panel clears it',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  const dots = () => [...doc.querySelectorAll('.task-dot')];
  const shown = () => dots().filter(d => !d.hasAttribute('hidden')).map(d => d.textContent);
  assert.equal(C.state.taskAttention, 'seen');
  assert.deepEqual(shown(), [], 'no number when nothing changed');

  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  assert.equal(C.state.taskAttention, 'changed');
  assert.equal(C.state.taskChanged, 3);
  assert.deepEqual(shown(), ['(3)', '(3)'], 'on the header control and on the tasks pill: the same count, bracketed');
  assert.match(doc.getElementById('agents-toggle').getAttribute('aria-label'), /3 task changes/);

  C.handle({ type: 'room', speaker: 'codex', text: TASKS_V2 }); // 1 ticked, 1 added
  assert.equal(C.state.taskChanged, 4, 'items added or changed, each counted once');

  // opening the panel on the tasks: seen
  doc.getElementById('agents-toggle').click();
  assert.equal(C.state.taskAttention, 'changed', 'the panel opened on the agents view: not the tasks');
  doc.querySelector('.ap-viewpill [data-apview="tasks"]').click();
  assert.equal(C.state.taskAttention, 'seen');
  assert.deepEqual(shown(), []);
  const seen = JSON.parse(w.localStorage.getItem('council-task-conv'))[''].seen;
  assert.equal(seen['pull the dataset'], 1, 'last-seen is kept per conversation');

  // while it is open, news is already seen
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V2 + '\n- [ ] Email the referee' });
  assert.deepEqual(shown(), []);
  // closed again: the next change counts from there, and only that change
  doc.getElementById('agents-close').click();
  C.handle({ type: 'room', speaker: 'codex', text: '- [x] Rebuild the deflator' });
  assert.equal(C.state.taskChanged, 1);
  // the owner's own tick is not news to the owner
  assert.equal(C.state.taskAttention, 'changed');
  doc.querySelector('.ap-viewpill [data-apview="tasks"]').click();
  assert.equal(C.state.taskAttention, 'changed', 'closed sheet: the pill alone is not "in view"');
  doc.getElementById('agents-toggle').click();
  assert.equal(C.state.taskAttention, 'seen');
});

test('tasks: the attention mode is one named field and refuses an illegal move',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  assert.deepEqual([...C.TASK_ATTENTION], ['seen', 'changed']);
  assert.equal(C.setTaskAttention('busy', 2), false, 'an unnamed mode is refused');
  assert.equal(C.setTaskAttention('changed', 0), false, 'changed with nothing changed is refused');
  assert.equal(C.state.taskAttention, 'seen');
  assert.equal(C.setTaskAttention('changed', 2), true);
  assert.equal(C.state.taskChanged, 2);
  // looking at the tasks is what "seen" means: changed is refused there
  doc.querySelector('.ap-viewpill [data-apview="tasks"]').click();
  doc.getElementById('agents-toggle').click();
  assert.equal(C.setTaskAttention('changed', 2), false);
  assert.equal(C.state.taskAttention, 'seen');
});

test('tasks: asked for, the list is also readable in the message — a mirror of the one list, behind the marker',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: '- [ ] Pull the dataset\n- [ ] Rebuild the deflator' });
  // without the marker: chip only
  assert.equal(doc.querySelectorAll('.task-mirror').length, 0);
  C.handle({ type: 'room', speaker: 'codex', text:
    'Here is the whole list.\n\n<!-- tasks:show -->\n- [ ] Rebuild the deflator\n- [ ] Pull the dataset\n- [ ] Write the changelog' });
  const msg = doc.querySelector('.msg.codex');
  assert.doesNotMatch(msg.textContent, /tasks:show/, 'the marker itself is never shown');
  assert.match(msg.querySelector('.body').textContent, /Here is the whole list/);
  const mirror = msg.querySelector('.task-mirror');
  assert.ok(mirror, 'the list is drawn inside the message');
  assert.deepEqual([...mirror.querySelectorAll('.md-tasktext')].map(x => x.textContent),
    ['Pull the dataset', 'Rebuild the deflator', 'Write the changelog'],
    'it mirrors the consolidated list (its order), not the message\'s own');
  assert.equal(mirror.querySelectorAll('.task-x').length, 0, 'no removing from a mirror');
  assert.deepEqual(panelItems(doc).length, 3, 'and the panel has it too');

  // a tick in the mirror ticks the one list
  const mb = mirror.querySelectorAll('input.task-box')[0];
  mb.checked = true;
  mb.dispatchEvent(new w.Event('change', { bubbles: true }));
  assert.deepEqual(panelBoxes(doc).map(b => b.checked), [true, false, false]);
  assert.deepEqual([...msg.querySelectorAll('.task-mirror input.task-box')].map(b => b.checked), [true, false, false]);

  // a marker without a list is just removed; a bot cannot show a list it did not write
  C.handle({ type: 'room', speaker: 'claude', text: '<!-- tasks:show -->\nNothing more to add.' });
  const last = [...doc.querySelectorAll('.msg.claude')].pop();
  assert.equal(last.querySelectorAll('.task-mirror').length, 0);
  assert.doesNotMatch(last.textContent, /tasks:show/);
});

test('tasks: the chip opens the panel on the tasks, and the panel can be closed again',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, geo } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  geo.top = 120;                                  // the reader is part-way up the chat
  chipsOf(doc.querySelector('.msg.claude'))[0].click();
  assert.ok(doc.body.classList.contains('agents-open'), 'the panel slides over the chat');
  assert.equal(doc.getElementById('agents-body').getAttribute('data-view'), 'tasks');
  assert.equal(w.localStorage.getItem('council-ap-view'), 'tasks');
  assert.equal(C.state.taskAttention, 'seen');
  doc.getElementById('agents-close').click();
  assert.equal(doc.body.classList.contains('agents-open'), false);
  assert.equal(geo.top, 120, 'back to the same place in the chat');
  assert.match(WIDE_CSS, /@media \(min-width: 1101px\) \{ #agents-close \{ display: none \} \}/,
    'the close button is only for the sheet');
});

test('tasks: an old conversation gets the same treatment on render — chips, and the same one list',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'clear_panes' });
  C.handle({ type: 'restore', entries: [
    { speaker: 'claude', text: TASKS_V1 },
    { speaker: 'codex', text: TASKS_V2 },
  ] });
  C.handle({ type: 'replay_done' });
  assert.equal(doc.querySelectorAll('#transcript .msg input').length, 0, 'no inline checklists');
  assert.equal(chipsOf(doc.querySelector('.msg.claude')).length, 1);
  assert.equal(chipsOf(doc.querySelector('.msg.codex')).length, 1);
  assert.deepEqual(panelItems(doc),
    ['Pull the dataset', 'Rebuild the deflator', 'Redraw figure 3', 'Re-run the regression']);
  assert.equal(C.state.taskAttention, 'seen', 'a conversation first seen with a list is not news');
  // what is stored is untouched: the raw message still has its list
  assert.match(doc.querySelector('.msg.claude').getAttribute('data-raw'), /- \[ \] Pull the dataset/);
});

test('tasks panel: per chat — a chat with no list has no section, and switching back restores it',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  const sec = doc.getElementById('tasks-sec');
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const projects = active => ({
    type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
    projects: [{
      id: 'p1', title: 'P', active: true, session_count: 2,
      sessions: [
        { session_id: 'sidA', title: 'A', updated_at: new Date().toISOString(), active: active === 'sidA' },
        { session_id: 'sidB', title: 'B', updated_at: new Date().toISOString(), active: active === 'sidB' },
      ],
    }],
  });
  C.handle(projects('sidA'));
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  assert.equal(sec.hasAttribute('hidden'), false);

  // switch to B, which has no checklist at all
  C.switchTo('sidB');
  C.handle({ type: 'hello', bridge_id: 'b2', resuming: true });
  C.handle({ type: 'replay_done', count: 0 });
  C.handle({ type: 'clear_panes' });
  C.handle({ type: 'restore', entries: [{ speaker: 'user', text: 'no lists here' }] });
  C.handle(projects('sidB'));
  C.handle({ type: 'ready' });
  assert.match(doc.getElementById('transcript').textContent, /no lists here/);
  assert.equal(sec.hasAttribute('hidden'), true, 'B has no list: the section is gone, not stale');
  assert.equal(doc.getElementById('tasks-body').textContent, '');

  // back to A: the cached paint alone restores the panel, before any event
  C.switchTo('sidA');
  assert.equal(sec.hasAttribute('hidden'), false, 'A brings its own list back');
  assert.deepEqual(panelItems(doc), ['Pull the dataset', 'Rebuild the deflator', 'Redraw figure 3']);
});

test('tasks panel: collapsing it is remembered',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'room', speaker: 'claude', text: TASKS_V1 });
  const fold = doc.getElementById('tasks-fold');
  assert.equal(fold.getAttribute('aria-expanded'), 'true');
  fold.click();
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.getElementById('tasks-body').hasAttribute('hidden'), true);
  assert.equal(w.localStorage.getItem('council-tasks-fold'), 'closed');
  // a later list respects the choice instead of springing open
  C.handle({ type: 'room', speaker: 'codex', text: TASKS_V2 });
  assert.equal(doc.getElementById('tasks-body').hasAttribute('hidden'), true);
  assert.equal(doc.getElementById('tasks-sec').hasAttribute('hidden'), false, 'the section itself stays');
});

// ------------------------------------------- project tasks panel (TASKS.md)

// The other kind of list: a file in the project that outlives every chat in
// it. The controller parses projects/<id>/TASKS.md and ships it on the
// `projects` event; the panel only paints it, read-only.

const PT = (tasks, extra = {}) => ({
  type: 'projects', active_project_id: 'p1', inbox_session_count: 0,
  inbox_sessions: [],
  projects: [
    { id: 'p1', title: 'Demo project', active: true, session_count: 0,
      sessions: [], ...(tasks === null ? {} : { tasks }), ...extra },
    { id: 'p2', title: 'Other project', active: false, session_count: 0,
      sessions: [], tasks: [{ text: 'Not this one', done: false }] },
  ],
});
const pItems = doc => [...doc.querySelectorAll('#ptasks-body li.md-task .md-tasktext')]
  .map(s => s.textContent.trim());

test('project tasks: the active project\'s TASKS.md, and only the active one\'s',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  const sec = doc.getElementById('ptasks-sec');
  assert.equal(sec.hasAttribute('hidden'), true, 'no projects event yet: no section');
  // same trap as #tasks-sec: display:flex outranks the UA's [hidden] rule
  assert.match(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'style.css'), 'utf8'),
    /#ptasks-sec\[hidden\][^{]*\{[^}]*display:\s*none/,
    'hidden must actually be invisible');

  C.handle(PT([
    { text: 'Pull the dataset', done: true },
    { text: 'Rebuild the deflator', done: false },
    { text: 'Redraw figure 3', done: false },
  ]));
  assert.equal(sec.hasAttribute('hidden'), false, 'a project list raises the section');
  assert.deepEqual(pItems(doc),
    ['Pull the dataset', 'Rebuild the deflator', 'Redraw figure 3']);
  assert.ok(!pItems(doc).includes('Not this one'), 'another project\'s list stays out');
  assert.match(doc.getElementById('ptasks-meta').textContent,
    /Demo project · 1\/3 done · TASKS\.md · read-only/);
  const boxes = [...doc.querySelectorAll('#ptasks-body input.md-tick')];
  assert.deepEqual(boxes.map(b => b.checked), [true, false, false]);
  assert.ok(boxes.every(b => b.disabled), 'the panel does not own that file');
  assert.equal(doc.querySelector('#ptasks-body li.md-task').classList.contains('done'), true);
});

test('project tasks: a project with no list has no section, and losing it puts it away',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle(PT([{ text: 'Ship it', done: false }]));
  assert.equal(doc.getElementById('ptasks-sec').hasAttribute('hidden'), false);
  // the key is omitted entirely for a project that keeps no list
  C.handle(PT(null));
  assert.equal(doc.getElementById('ptasks-sec').hasAttribute('hidden'), true);
  assert.deepEqual(pItems(doc), []);
  // and an empty array is the same thing
  C.handle(PT([{ text: 'Back again', done: false }]));
  C.handle(PT([]));
  assert.equal(doc.getElementById('ptasks-sec').hasAttribute('hidden'), true);
});

test('project tasks: bot-written junk is dropped, never painted',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  C.handle(PT([
    null,
    'a bare string',
    { done: true },
    { text: '   ' },
    { text: 'The only real one' },
    { text: '<img src=x onerror=alert(1)>', done: 'yes' },
  ]));
  assert.deepEqual(pItems(doc), ['The only real one', '<img src=x onerror=alert(1)>']);
  assert.equal(doc.querySelectorAll('#ptasks-body img').length, 0, 'text, not markup');
  // `done: 'yes'` is truthy, and that is all the panel claims to know
  assert.match(doc.getElementById('ptasks-meta').textContent, /1\/2 done/);
  // a `tasks` that is not an array at all must not throw
  C.handle(PT('nonsense'));
  assert.equal(doc.getElementById('ptasks-sec').hasAttribute('hidden'), true);
});

test('project tasks: collapsing it is remembered, and the empty state knows about it',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'replay_done' });
  const none = doc.getElementById('tasks-none');
  w.localStorage.setItem('council-ap-view', 'tasks');
  C.handle(PT([{ text: 'Ship it', done: false }]));
  assert.equal(none.hasAttribute('hidden'), true,
    'a project list is something in the tasks view, so it is not empty');

  const fold = doc.getElementById('ptasks-fold');
  assert.equal(fold.getAttribute('aria-expanded'), 'true');
  fold.click();
  assert.equal(fold.getAttribute('aria-expanded'), 'false');
  assert.equal(doc.getElementById('ptasks-body').hasAttribute('hidden'), true);
  assert.equal(w.localStorage.getItem('council-ptasks-fold'), 'closed');
  C.handle(PT([{ text: 'Ship it', done: true }]));
  assert.equal(doc.getElementById('ptasks-body').hasAttribute('hidden'), true,
    'a revised list respects the choice instead of springing open');
  assert.equal(doc.getElementById('ptasks-sec').hasAttribute('hidden'), false);

  C.handle(PT(null));
  assert.equal(none.hasAttribute('hidden'), false, 'nothing anywhere: the empty state');
});

// The left panel (pills, rows, moving, renaming, Settings) has its own file:
// tests/council-left-panel.test.mjs.

// ── the typewriter ───────────────────────────────────────────────────────
// The claim is not that the chat is slower. It is that text already in hand
// is revealed at a readable pace instead of landing in lurches the size of
// whatever the bridge happened to buffer — and that the pace is a FRACTION OF
// THE BACKLOG, so a burst catches up in a few frames and the authoritative
// final text is never held back at all.
test('typewriter: a burst is paced, the drain catches up, and the final text lands whole',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello' });
  C.handle({ type: 'replay_done' });
  C.setTyping('type');
  const burst = 'x'.repeat(400);
  C.handle({ type: 'stream', kind: 'text_delta', stream_id: 's1', model: 'claude', text: burst });
  const s = C.state.streams['claude:s1'];
  const body = () => doc.querySelector('.msg.claude.streaming .body').textContent;
  assert.equal(s.text.length, 400, 'all 400 characters are in hand');
  assert.ok(body().length < 400, 'but the whole burst is not dumped on screen');
  // step the drain by hand rather than waiting on wall time
  let ticks = 0;
  while (s.shown < 400 && ticks < 200) { C.typeDrain(); ticks++; }
  assert.ok(ticks < 60, `the drain catches up in a few frames, not hundreds (took ${ticks})`);
  assert.equal(body(), burst, 'and every character arrived, in order');
  // …and the room event paints the authoritative text whole, streaming class gone
  C.handle({ type: 'room', speaker: 'claude', stream_id: 's1', text: 'the settled answer' });
  assert.equal(doc.querySelector('.msg.claude.streaming'), null, 'stream finalized');
  assert.match(doc.querySelectorAll('.msg.claude .body')[0].textContent, /the settled answer/);
});

test('typewriter: instant is the way back, and it is remembered',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'hello' });
  C.handle({ type: 'replay_done' });
  C.setTyping('instant');
  assert.equal(C.typingPref(), 'instant');
  assert.equal(w.localStorage.getItem('council-typing'), 'instant', 'the choice outlives the tab');
  const burst = 'y'.repeat(400);
  C.handle({ type: 'stream', kind: 'text_delta', stream_id: 's2', model: 'claude', text: burst });
  assert.equal(doc.querySelector('.msg.claude.streaming .body').textContent, burst,
    'instant mode shows the whole chunk the moment it lands');
  // the switch in the sidebar footer says which half is on
  const on = doc.querySelector('#typing-toggle .seg-btn.on');
  assert.equal(on.dataset.typingOpt, 'instant');
  assert.equal(on.getAttribute('aria-pressed'), 'true');
  // …and clicking the other half moves it back
  doc.querySelector('#typing-toggle [data-typing-opt="type"]').click();
  assert.equal(C.typingPref(), 'type');
  assert.equal(doc.querySelector('#typing-toggle .seg-btn.on').dataset.typingOpt, 'type');
});

test('typewriter: a reader who asked for less motion gets instant, whatever the switch says',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'hello' });
  C.handle({ type: 'replay_done' });
  w.matchMedia = q => ({ matches: /prefers-reduced-motion:\s*reduce/.test(q), media: q,
    addEventListener() { }, removeEventListener() { }, addListener() { }, removeListener() { } });
  C.setTyping('type');            // the reader's setting stands…
  assert.equal(C.typingPref(), 'type');
  const burst = 'z'.repeat(400);
  C.handle({ type: 'stream', kind: 'text_delta', stream_id: 's3', model: 'claude', text: burst });
  assert.equal(doc.querySelector('.msg.claude.streaming .body').textContent, burst,
    '…but nothing is paced while the OS asks for reduced motion');
  C.renderTyping();
  const seg = doc.querySelector('#typing-toggle .seg');
  assert.equal(seg.getAttribute('data-forced'), '1', 'the switch says the choice is not live');
  assert.equal(doc.querySelector('#typing-toggle .seg-btn.on').dataset.typingOpt, 'instant');
  assert.ok([...seg.querySelectorAll('.seg-btn')].every(b => b.disabled), 'and stops offering it');
});

test('the Gemini mark works only while it works: spins, shows the outcome, then goes',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello' });
  C.handle({ type: 'replay_done' });
  const mark = () => doc.querySelector('#avatars .avatar-ring.gemini');
  const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';

  // Gemini is not a participant: no mark at all until it is actually working
  assert.equal(mark(), null, 'no Gemini mark before a watch');
  assert.equal(doc.querySelectorAll('#avatars .avatar-ring').length, 2);

  C.handle({ type: 'video_watch', state: 'start', url: YT, model: 'gemini-3.8-flash' });
  assert.ok(mark(), 'the mark appears when the watch starts');
  assert.ok(mark().classList.contains('working'), 'and spins while it runs');
  assert.match(mark().getAttribute('title'), /Gemini is watching https:\/\/www\.youtube\.com/);
  assert.ok(mark().querySelector('svg'), 'the mark is inline SVG — no external image');

  // done: a tick, briefly, then nothing — no idle mark, no running count
  C.handle({ type: 'video_watch', state: 'done', url: YT, seconds: 12.4 });
  assert.equal(mark().classList.contains('working'), false);
  assert.ok(mark().classList.contains('done'));
  assert.ok(mark().querySelector('.tick-badge'), 'the outcome is shown');
  await new Promise(r => setTimeout(r, 1700));
  assert.equal(mark(), null, 'and the mark leaves the header');

  // an error stays up longer, and warns
  C.handle({ type: 'video_watch', state: 'start', url: YT });
  C.handle({ type: 'video_watch', state: 'error', url: YT, error: 'private video' });
  assert.ok(mark().classList.contains('warn'), 'a failed watch warns');
  assert.match(mark().getAttribute('title'), /Gemini could not watch/);
  await new Promise(r => setTimeout(r, 1700));
  assert.ok(mark(), 'a warning outlives a tick');

  // a watch whose ending never arrived must not spin forever
  C.handle({ type: 'video_watch', state: 'start', url: YT });
  assert.ok(mark().classList.contains('working'));
  C.handle({ type: 'ready' });
  assert.equal(mark(), null, 'an idle turn takes a stranded watch down');
});

test('a Gemini video report is its own message — folded, with the watcher’s mark',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello' });
  C.handle({ type: 'replay_done' });
  const YT = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  const report = `Gemini · watched ${YT} in 12s (gemini-3.8-flash)\n\n`
    + 'A talk about night trains.\n\n' + [...Array(20)].map((_, i) => `00:0${i % 10} section ${i}`).join('\n');
  C.handle({ type: 'room', speaker: 'gemini', text: report });

  const msg = doc.querySelector('.msg.gemini');
  assert.ok(msg, 'the report is a message of its own, not a system whisper');
  assert.match(msg.querySelector('.who').textContent, /Gemini · watched https:\/\/www\.youtube\.com/);
  assert.ok(msg.querySelector('.who svg'), 'wearing the watcher’s mark');
  const body = msg.querySelector('.body');
  assert.match(body.textContent, /A talk about night trains/);
  assert.doesNotMatch(body.textContent, /Watched video:/, 'the bots’ envelope is not shown to the reader');
  assert.ok(body.classList.contains('clipped'), 'a long report is folded');

  // …and unfolds on demand, both ways
  const more = msg.querySelector('[data-act="gemini-more"]');
  assert.equal(more.textContent, 'show more');
  more.click();
  assert.equal(msg.querySelector('.body').classList.contains('clipped'), false);
  assert.equal(msg.querySelector('[data-act="gemini-more"]').textContent, 'show less');
  msg.querySelector('[data-act="gemini-more"]').click();
  assert.ok(msg.querySelector('.body').classList.contains('clipped'));
});

// ---------------------------------------------------------------- dictation

test('dictation: full Council page initializes Claude selector when advertised',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const {doc,C}=await mkMicHarness(t,{status:{ok:true,claude:{available:true,busy:false}}});
  assert.equal(doc.getElementById('mic').hidden,false);
  assert.ok(doc.getElementById('dictation-engine'));
  assert.equal(doc.getElementById('dictation-engine').value,'whisper');
  await C.dictInit();
  assert.equal(doc.querySelectorAll('#dictation-engine').length,1,'refresh does not duplicate selector');
});

// a fake page for the mic: GET /transcribe answers `status`, POST /transcribe
// answers with `text`; MediaRecorder and getUserMedia are minimal fakes that
// hand back one chunk of "audio" when stopped
async function mkMicHarness(t, { status = { ok: true, model: 'm' }, text = 'hello there', live = null } = {}) {
  const { GlobalWindow } = await import('happy-dom');
  const vm = await import('node:vm');
  const w = new GlobalWindow({ url: 'http://localhost/', width: 1280, height: 900 });
  t.after(() => w.happyDOM.close());
  const doc = w.document;
  const html = fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'index.html'), 'utf8');
  doc.write(html.replace(/<script[^>]*src=[^>]*><\/script>/g, ''));
  const posts = [];
  const gets = [];
  w.fetch = async (url, opts) => {
    if (url === '/dictation/transcribe' && (!opts || opts.method === 'GET')) {
      gets.push(url);
      return { status: 200, json: async () => status };
    }
    const body = opts && opts.body ? JSON.parse(opts.body) : null;
    posts.push({ url, body });
    if (url === '/dictation/transcribe') return { status: 200, json: async () => ({ ok: true, text, seconds: 1, took_ms: 5, model: 'm' }) };
    return { status: 200, json: async () => ({ ok: true }) };
  };
  w.EventSource = class { constructor() { } close() { } };
  w.WebSocket = class { constructor() { } close() { } send() { } };
  const rec = { gum: 0, stopped: 0, mimes: [] };
  const track = { stop() { rec.stopped++; } };
  Object.defineProperty(w.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async c => { rec.gum++; assert.equal(c && c.audio, true); return { getTracks: () => [track] }; } },
  });
  w.MediaRecorder = class extends w.EventTarget {
    static isTypeSupported(m) { return m === 'audio/mp4'; } // like iOS Safari
    constructor(stream, opts) { super(); this.mimeType = (opts && opts.mimeType) || ''; rec.mimes.push(this.mimeType); this.state = 'inactive'; }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      const ev = new w.Event('dataavailable');
      ev.data = new w.Blob(['fake-audio'], { type: 'audio/mp4' });
      this.dispatchEvent(ev);
      this.dispatchEvent(new w.Event('stop'));
    }
  };
  vm.createContext(w);
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'claude-dictation.js'), 'utf8'), w);
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'cohere-live.js'), 'utf8'), w);
  if (live) live(w);
  vm.runInContext(fs.readFileSync(path.join(HOME, 'frontends', 'council', 'assets', 'app.js'), 'utf8'), w);
  await new Promise(r => setTimeout(r, 20)); // the status GET settles
  return { w, doc, C: w.__council, posts, gets, rec };
}
const until = async (pred, ms = 2000) => {
  const t0 = Date.now();
  while (!pred()) { if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 10)); }
};

test('dictation: tap, tap posts the clip to /transcribe and the words land at the caret (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, posts, gets, rec } = await mkMicHarness(t, { text: 'dictated words' });
  const mic = doc.getElementById('mic');
  const input = doc.getElementById('input');
  assert.deepEqual(gets, ['/dictation/transcribe'], 'status asked once on load');
  assert.equal(mic.hidden, false, 'mic shows when the server can transcribe');
  input.value = 'before after';
  input.setSelectionRange(6, 6); // caret right after "before"
  mic.click();
  await until(() => mic.classList.contains('recording'));
  assert.equal(rec.gum, 1);
  assert.deepEqual([...rec.mimes], ['audio/mp4'], 'first supported type in the preference list');
  assert.match(doc.querySelector('.composer-hint').textContent, /recording… tap to stop/);
  mic.click();
  await until(() => posts.some(p => p.url === '/dictation/transcribe'));
  const p = posts.find(p => p.url === '/dictation/transcribe');
  assert.equal(p.body.mime, 'audio/mp4');
  assert.equal(Buffer.from(p.body.audio_b64, 'base64').toString(), 'fake-audio');
  await until(() => !mic.classList.contains('transcribing'));
  assert.equal(input.value, 'before dictated words after');
  assert.equal(rec.stopped, 1, 'the mic track is released');
  assert.equal(posts.filter(p => p.url === '/input').length, 0, 'never sent on its own');
  assert.equal(doc.getElementById('send').disabled, false);
  assert.doesNotMatch(doc.querySelector('.composer-hint').textContent, /recording|transcribing/);
});

test('dictation: without a model the mic still shows, a tap shows a dismissable notice and never records (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const reason = 'Dictation needs a speech-to-text model on this computer, and none is installed. Ask your agent to set up dictation (see docs/dictation-setup.md), or keep typing.';
  const { doc, posts, rec } = await mkMicHarness(t, { status: { ok: false, model: '', missing: 'model', reason } });
  const mic = doc.getElementById('mic');
  const notice = doc.getElementById('dict-notice');
  assert.equal(mic.hidden, false, 'the button is not hidden');
  assert.equal(mic.classList.contains('unavailable'), true, 'dimmed');
  assert.equal(notice.hidden, true);
  mic.click();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(notice.hidden, false);
  assert.equal(notice.textContent.replace(/\s+/g, ' ').includes(reason), true);
  assert.equal(rec.gum, 0, 'the microphone was not asked for');
  assert.equal(mic.classList.contains('recording'), false);
  assert.equal(posts.filter(p => p.url === '/dictation/transcribe').length, 0);
  doc.getElementById('dict-notice-x').click();
  assert.equal(notice.hidden, true, 'dismissed');
});

test('dictation: Esc while recording throws the clip away; no request (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, posts, rec } = await mkMicHarness(t);
  const mic = doc.getElementById('mic');
  mic.click();
  await until(() => mic.classList.contains('recording'));
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  await new Promise(r => setTimeout(r, 30));
  assert.equal(mic.classList.contains('recording'), false);
  assert.equal(posts.filter(p => p.url === '/dictation/transcribe').length, 0);
  assert.equal(rec.stopped, 1);
  assert.equal(doc.getElementById('input').value, '');
});

// ------------------------------------------------- failures the page must survive

test('a message the server never got comes back to the box; nothing is marked busy (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  w.fetch = async () => { throw new Error('network down'); };
  const input = doc.getElementById('input');
  input.value = 'my carefully typed thought';
  C.submit();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(input.value, 'my carefully typed thought', 'the words are put back');
  assert.equal(C.state.roomTurn, 'idle');
  assert.equal(doc.getElementById('stop').hasAttribute('hidden'), true, 'no stuck stop button');
  const sys = [...doc.querySelectorAll('.msg.system')].pop();
  assert.match(sys.textContent, /not sent/);
});

test('"N messages queued" belongs to the chat it was counted in (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'queue', pending: 2 });
  const note = doc.getElementById('queue-note');
  assert.match(note.textContent, /2 messages queued/);
  C.switchTo('sidB');
  assert.equal(note.hasAttribute('hidden'), true);
  assert.equal(note.textContent, '');
});

test('connection: a retry left over from a drop is cancelled by a chat switch — one live socket, never two (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, C } = await mkHarness(t);
  const first = C.conn.sock;
  first.onopen();
  assert.equal(C.conn.mode, 'live');
  assert.equal(w.document.getElementById('st-conn').textContent, '● live');
  // the connection drops: a retry is scheduled…
  first.onclose();
  assert.equal(C.conn.mode, 'retrying');
  assert.equal(w.document.getElementById('st-conn').textContent, '○ reconnecting…');
  // …then the reader opens another chat before it fires
  const socks = [];
  w.WebSocket = class { constructor(url) { this.url = url; this.closed = false; socks.push(this); } close() { this.closed = true; } send() { } };
  C.switchTo('sidB');
  assert.equal(C.conn.mode, 'connecting');
  assert.equal(C.conn.retryTimer, null, 'the old retry is cancelled');
  await new Promise(r => setTimeout(r, 1200)); // past the 1s retry
  assert.equal(socks.length, 1, 'one socket, not two');
  assert.match(socks[0].url, /chat=sidB/);
  // the dropped socket, were it to speak again, is not heard twice over
  const before = w.document.querySelectorAll('.msg').length;
  if (first.onmessage) first.onmessage({ data: JSON.stringify({ type: 'room', speaker: 'claude', text: 'stale' }) });
  assert.equal(w.document.querySelectorAll('.msg').length, before);
  assert.equal(C.setConnMode('retrying'), true);
  assert.equal(C.setConnMode('live'), false, 'retrying → live is refused');
  assert.equal(C.setConnMode('connecting'), true); // and its timer is gone with it
  assert.equal(C.conn.retryTimer, null);
});

test('connection: a stream gone silent (a phone woken from sleep) is reopened and the chat caught up; a quiet live one is left alone (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, wsUrls } = await mkHarness(t);
  const first = C.conn.sock;
  first.onopen();
  // the server's hello says how often it speaks at the least
  first.onmessage({ data: JSON.stringify({ type: 'hello', bridge_id: 'b1', heartbeat_ms: 15000 }) });
  first.onmessage({ data: JSON.stringify({ type: 'replay_done' }) });
  assert.equal(C.conn.mode, 'live');
  assert.equal(C.conn.heartbeatMs, 15000);
  // the reader comes back to a stream that spoke a moment ago: nothing to do
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.equal(C.conn.sock, first, 'a stream heard from recently is kept');
  assert.equal(wsUrls.length, 1);
  // a ping counts as the stream speaking
  C.conn.heardAt = Date.now() - 60000;
  first.onmessage({ data: JSON.stringify({ type: 'ping' }) });
  assert.ok(Date.now() - C.conn.heardAt < 1000, 'a ping counts as hearing from the stream');
  // the phone slept: the socket still says open, but nothing has come for a
  // minute (the server pings every 15s) — on waking the page opens a new one,
  // whose replay brings the turns it missed
  C.conn.heardAt = Date.now() - 60000;
  doc.dispatchEvent(new w.Event('visibilitychange'));
  assert.equal(wsUrls.length, 2, 'a fresh stream is opened on waking');
  assert.notEqual(C.conn.sock, first);
  assert.equal(C.conn.mode, 'connecting');
  // the dead socket, should it ever speak, is not heard
  assert.equal(first.onmessage, null, 'the dead socket is unhooked');
  // and while the page simply stays open, the watchdog's limit does the same
  C.conn.sock.onopen();
  assert.equal(C.reviveIfSilent(45000), false, 'just opened: not silent');
  C.conn.heardAt = Date.now() - 60000;
  assert.equal(C.reviveIfSilent(45000), true);
  assert.equal(wsUrls.length, 3);
  // a pending retry runs at once when the reader is back, not after its back-off
  C.conn.sock.onopen();
  C.conn.sock.onclose();
  assert.equal(C.conn.mode, 'retrying');
  w.dispatchEvent(new w.Event('online'));
  assert.equal(C.conn.mode, 'connecting');
  assert.equal(wsUrls.length, 4);
});

test('whose turn: the working light passes from Claude to Codex as the turn does, on the header and in the agents panel (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  const working = () => [...doc.querySelectorAll('#avatars .avatar-ring.working')]
    .map(r => /Claude/.test(r.title) ? 'claude' : 'codex').join(',');
  const card = a => doc.querySelector(`.agent-card[data-agent="${a}"] .ac-activity`).textContent;
  C.handle({ type: 'user_echo', text: 'both of you' });
  C.handle({ type: 'stream', kind: 'start', stream_id: 's1', pane: 'room', model: 'claude' });
  C.handle({ type: 'stream', kind: 'text_delta', stream_id: 's1', pane: 'room', model: 'claude', text: 'mine' });
  assert.equal(working(), 'claude');
  assert.equal(card('claude'), 'working…');
  assert.equal(card('codex'), 'idle');
  C.handle({ type: 'stream', kind: 'done', stream_id: 's1', pane: 'room', model: 'claude', outcome: 'completed' });
  C.handle({ type: 'room', speaker: 'claude', text: 'mine', stream_id: 's1' });
  // Claude has finished; the room is still busy with Codex's turn
  C.handle({ type: 'stream', kind: 'start', stream_id: 's2', pane: 'room', model: 'codex' });
  C.handle({ type: 'stream', kind: 'text_delta', stream_id: 's2', pane: 'room', model: 'codex', text: 'and mine' });
  assert.equal(working(), 'codex', 'only the bot whose turn it is spins');
  assert.equal(card('claude'), 'idle');
  assert.equal(card('codex'), 'working…', 'the panel shows Codex at work before it calls any tool');
  assert.equal(C.state.roomTurn, 'working', 'the room is still mid-turn');
  // a bridge that sends no 'done' still ends the turn with the bot's message
  C.handle({ type: 'room', speaker: 'codex', text: 'and mine', stream_id: 's2' });
  assert.equal(working(), '');
  assert.equal(card('codex'), 'idle');
  C.handle({ type: 'ready' });
  assert.equal(C.state.roomTurn, 'idle');
  // only the two named modes exist, and a bot that is not one is refused
  assert.equal(C.setAgentMode('claude', 'thinking'), false);
  assert.equal(C.setAgentMode('gemini', 'working'), false);
  assert.equal(C.setAgentMode('claude', 'idle'), false, 'already idle: no move');
});

test('permission card: shows the decision only once the server took it; a failed answer stays answerable (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  w.fetch = async () => { throw new Error('network down'); };
  C.handle({ type: 'permission_request', model: 'codex', path: '/x/file.md', reason: 'r' });
  const card = doc.querySelector('.msg.card.perm');
  card.querySelector('button.allow').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(card.classList.contains('answered'), false, 'not shown as allowed');
  assert.doesNotMatch(card.textContent, /\ballowed\b/);
  assert.match(card.textContent, /not sent/);
  assert.equal(card.querySelector('button.allow').disabled, false, 'still answerable');
  // the server's default-deny lands on the card instead of being dropped
  C.handle({ type: 'permission_timeout' });
  assert.ok(card.classList.contains('answered'));
  assert.match(card.textContent, /timed out — denied by default/);
  assert.doesNotMatch(card.textContent, /not sent/);
  // and with the server answering, the click settles it as before
  w.fetch = async () => ({ status: 200, json: async () => ({ ok: true }) });
  C.handle({ type: 'permission_request', model: 'claude', path: '/x/b.md', reason: 'r' });
  const card2 = [...doc.querySelectorAll('.msg.card.perm')].pop();
  card2.querySelector('button.allow').click();
  await new Promise(r => setTimeout(r, 20));
  assert.ok(card2.classList.contains('answered'));
  assert.match(card2.textContent, /allowed/);
});

test('permission cards: the second bot\'s question comes after the first is answered, and each answer names its own question (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, posts } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1' });
  C.handle({ type: 'replay_done' });
  C.handle({ type: 'permission_request', request_id: 'q1', model: 'claude', path: '/x/a', reason: 'r' });
  posts.length = 0;
  doc.querySelector('.msg.card.perm button.allow').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts[0], { url: '/permission', body: { bridge: 'b1', allow: true, request_id: 'q1' } });
  // the controller clears the first, then puts the waiting one
  C.handle({ type: 'permission_cleared' });
  C.handle({ type: 'permission_request', request_id: 'q2', model: 'codex', path: '/x/b', reason: 'r' });
  const cards = doc.querySelectorAll('.msg.card.perm');
  assert.equal(cards.length, 2);
  assert.match(cards[0].textContent, /allowed/);
  assert.match(cards[1].textContent, /@codex wants to write/);
  cards[1].querySelector('button.deny').click();
  await new Promise(r => setTimeout(r, 10));
  assert.deepEqual(posts[1].body, { bridge: 'b1', allow: false, request_id: 'q2' });
});

test('a message waiting for a chat that never opens is not lost silently: one line, and the words go back to the box', async t => {
  const { wsConnect } = await import('./fixtures/ws-client.mjs');
  const s = await startServer();
  t.after(s.stop);
  const c = await wsConnect({ host: '127.0.0.1', port: s.port, path: '/ws?chat=die00001' });
  t.after(() => c.close());
  const hello = await c.next(e => e.type === 'hello');
  assert.equal(hello.resuming, true);
  const r = await (await post(s.base, '/input', { text: 'my long careful message', bridge: hello.bridge_id })).json();
  assert.equal(r.ok, true, 'taken: it waits for the chat to open');
  const ns = await c.next(e => e.type === 'not_sent', 8000);
  assert.deepEqual(ns.texts, ['my long careful message']);
  assert.equal(ns.text, 'Not sent: this chat could not be opened, so your message did not reach the bots. The words are back in the message box.');
  // the exit may come in a later frame than the line: wait for it, then check the order
  const exit = await c.next(e => e.type === 'bridge_exit', 8000);
  assert.ok(c.events.indexOf(exit) > c.events.indexOf(ns), 'the exit is reported after it');
  assert.ok(!fs.readFileSync(s.rx, 'utf8').includes('my long careful message'), 'it never reached a bot');
});

test('not sent (page): the line shows and the words come back to the box, ahead of anything typed since (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { doc, C, transcript } = await mkHarness(t);
  C.handle({ type: 'hello', bridge_id: 'b1', resuming: true });
  C.handle({ type: 'replay_done' });
  const input = doc.getElementById('input');
  input.value = 'typed since';
  C.handle({ type: 'not_sent', texts: ['first try'], text: 'Not sent: this chat could not be opened, so your message did not reach the bots. The words are back in the message box.' });
  assert.match(transcript.textContent, /Not sent: this chat could not be opened/);
  assert.equal(input.value, 'first try\ntyped since');
});

test('permission: the answer reaches the bot process naming the question it answers', async t => {
  const s = await startServer();
  t.after(s.stop);
  await post(s.base, '/input', { text: '/trigger-permission' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'permission_request'));
  await post(s.base, '/permission', { allow: true, request_id: 'r1' });
  await sseUntil(s.base, evs => evs.some(e => e.type === 'room' && /permission: true/.test(e.text)));
  const sent = fs.readFileSync(`${s.rx}.perm`, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(sent, [{ type: 'permission_response', allow: true, request_id: 'r1' }]);
});

test('dictation: a second tap while the browser asks for the mic starts nothing; Esc then lets the mic go (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { w, doc, C, rec } = await mkMicHarness(t);
  let grant;
  let asked = 0;
  const stopped = [];
  Object.defineProperty(w.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: () => { asked++; return new Promise(r => { grant = r; }); } },
  });
  const stream = { getTracks: () => [{ stop() { stopped.push(1); } }] };
  const mic = doc.getElementById('mic');
  mic.click();
  mic.click(); // impatient second tap while the permission prompt is up
  mic.click();
  assert.equal(asked, 1, 'asked for the microphone once');
  assert.equal(C.dict.mode, 'asking');
  grant(stream);
  await until(() => C.dict.mode === 'recording');
  assert.equal(rec.mimes.length, 1, 'one recorder');
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(C.dict.mode, 'idle');
  // Esc while the browser is asking: the stream that arrives afterwards is
  // stopped at once
  stopped.length = 0;
  mic.click();
  assert.equal(C.dict.mode, 'asking');
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(C.dict.mode, 'idle');
  grant(stream);
  await new Promise(r => setTimeout(r, 20));
  assert.equal(stopped.length, 1, 'the late stream is released');
  assert.equal(C.dict.mode, 'idle');
  assert.equal(rec.mimes.length, 1, 'no recorder for it');
  assert.equal(C.setDictMode('transcribing'), false, 'idle → transcribing is refused');
});

test('server survives a bot process that stops reading, and an uncaught error is logged, not fatal', async t => {
  // a bridge that closes its input at once and then just stays alive: every
  // write to it fails with EPIPE
  const script = 'echo "{}" > "$BOTFERENCE_PROJECT_ROOT/rx.txt.env"; exec 0<&-; exec sleep 30';
  const s = await startServer({ env: { COUNCIL_BRIDGE_CMD: JSON.stringify(['/bin/sh', '-c', script]) } });
  t.after(s.stop);
  await new Promise(r => setTimeout(r, 200));
  for (let i = 0; i < 5; i++) {
    await post(s.base, '/input', { text: 'hello ' + i }).catch(() => null);
    await new Promise(r => setTimeout(r, 50));
  }
  await new Promise(r => setTimeout(r, 200));
  assert.equal(s.proc.exitCode, null, 'the server is still running');
  const r = await fetch(s.base + '/');
  assert.equal(r.status, 200);
});

// ------------------------------------------------ dictation engine picker
const SKIP_HD = { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' };
const recordOnce = async (doc) => {
  const mic = doc.getElementById('mic');
  mic.click();
  await until(() => mic.classList.contains('recording'));
  mic.click();
  await until(() => !mic.classList.contains('transcribing') && !mic.classList.contains('recording'));
};

test('dictation engines: Cohere is offered only when installed', SKIP_HD, async t => {
  const a = await mkMicHarness(t, { status: { ok: true, cohere: { state: 'off', installed: true } } });
  const sel = a.doc.getElementById('dictation-engine');
  assert.ok(sel, 'picker shows');
  assert.deepEqual([...sel.options].map(o => o.textContent), ['Whisper', 'Cohere (local)']);
  assert.equal(sel.value, 'whisper');
  const b = await mkMicHarness(t, { status: { ok: true, cohere: { state: 'off', installed: false } } });
  assert.equal(b.doc.getElementById('dictation-engine'), null, 'no picker without a choice');
  const c = await mkMicHarness(t, { status: { ok: true, claude: { available: true }, cohere: { installed: true } } });
  assert.deepEqual([...c.doc.getElementById('dictation-engine').options].map(o => o.value), ['whisper', 'cohere', 'claude']);
});

test('dictation engines: a Cohere recording POSTs engine cohere; Whisper does not', SKIP_HD, async t => {
  const h = await mkMicHarness(t, { status: { ok: true, cohere: { installed: true } }, text: 'cohere words' });
  const sel = h.doc.getElementById('dictation-engine');
  await recordOnce(h.doc);
  const w = h.posts.filter(p => p.url === '/dictation/transcribe');
  assert.equal(w.length, 1);
  assert.equal('engine' in w[0].body, false, 'whisper default sends no engine');
  sel.value = 'cohere'; sel.dispatchEvent(new h.w.Event('change'));
  assert.equal(h.C.dict.engine, 'cohere');
  assert.equal(h.w.localStorage.getItem('botference.dictation-engine'), 'cohere');
  await recordOnce(h.doc);
  const c = h.posts.filter(p => p.url === '/dictation/transcribe');
  assert.equal(c.length, 2);
  assert.equal(c[1].body.engine, 'cohere');
  assert.match(h.doc.getElementById('input').value, /cohere words/);
});

test('dictation engines: the engine moves only when idle and only to an offered one', SKIP_HD, async t => {
  const h = await mkMicHarness(t, { status: { ok: true, cohere: { installed: true } } });
  assert.equal(h.C.setDictEngine('bogus'), false);
  assert.equal(h.C.setDictEngine('claude'), false, 'not offered');
  h.doc.getElementById('mic').click();
  await until(() => h.C.dict.mode === 'recording');
  assert.equal(h.C.setDictEngine('cohere'), false, 'refused while recording');
  assert.equal(h.doc.getElementById('dictation-engine').disabled, true);
  h.C.setDictMode('idle');
  assert.equal(h.C.setDictEngine('cohere'), true);
});

test('dictation engines: Cohere is usable when Whisper is missing', SKIP_HD, async t => {
  const reason = 'no whisper model';
  const h = await mkMicHarness(t, { status: { ok: false, missing: 'model', reason, cohere: { installed: true } } });
  const mic = h.doc.getElementById('mic');
  assert.equal(h.C.dict.engine, 'cohere', 'defaults to the engine that works');
  assert.equal(h.C.dict.avail, 'ready');
  assert.equal(mic.classList.contains('unavailable'), false);
  // choosing Whisper (unavailable) shows the notice; back to Cohere records
  h.C.setDictEngine('whisper');
  assert.equal(h.C.dict.avail, 'missing');
  mic.click();
  assert.equal(h.doc.getElementById('dict-notice').hidden, false);
  h.C.setDictEngine('cohere');
  assert.equal(h.C.dict.avail, 'ready');
  await recordOnce(h.doc);
  assert.equal(h.posts.find(p => p.url === '/dictation/transcribe').body.engine, 'cohere');
});

// ── Cohere live: alignment, the composer view, the session, and the engine choice ──
test('cohere live: LCS alignment keeps unchanged words, marks replaced ones changed and new ones added', SKIP_HD, async t => {
  const { w } = await mkMicHarness(t);
  const L = w.CohereLive;
  assert.deepEqual([...L.align(['the', 'quick', 'brown'], ['The', 'quick', 'brown', 'fox'])], [0, 1, 2, -1], 'case and punctuation do not break a match');
  const p = L.plan(['I', 'scream', 'for', 'ice'], ['Ice', 'cream', 'for', 'ice', 'cream.']);
  assert.deepEqual(p.map(x => [x.text, x.from, x.cls]), [['Ice', -1, 'changed'], ['cream', -1, 'changed'], ['for', 2, ''], ['ice', 3, ''], ['cream.', -1, 'added']]);
  assert.deepEqual(L.plan([], ['a', 'b']).map(x => x.cls), ['added', 'added']);
  assert.deepEqual(L.plan(['a', 'b'], []), []);
  assert.deepEqual([...L.tokenize('  hello   world ')], ['hello', 'world']);
  // the resampler: 48 kHz → 16 kHz keeps the remainder between blocks
  const r = L.resampler(48000);
  assert.equal(r(new Float32Array(2048)).length + r(new Float32Array(2048)).length, Math.floor(4096 / 3));
});

test('cohere live: the composer view draws committed text solid and live text grey, and keeps what was said', SKIP_HD, async t => {
  const { w, doc } = await mkMicHarness(t);
  const input = doc.getElementById('input');
  input.value = 'Before after'; input.setSelectionRange(6, 6);
  const v = w.CohereLive.createView(input);
  v.start();
  v.partial('hello');
  assert.equal(input.value, 'Before hello after');
  const mirror = doc.querySelector('.cl-mirror');
  assert.ok(mirror, 'a mirror over the box while dictating');
  assert.ok(input.classList.contains('cl-dictating'));
  const live1 = mirror.querySelector('.cl-live .cl-tok');
  v.partial('hello world');
  assert.equal(mirror.querySelector('.cl-live .cl-tok'), live1, 'an unchanged word keeps its element');
  assert.ok(mirror.querySelectorAll('.cl-live .cl-tok')[1].classList.contains('added'));
  v.final('Hello world.');
  assert.equal(mirror.querySelector('.cl-committed').textContent, 'Hello world.');
  assert.equal(mirror.querySelectorAll('.cl-live .cl-tok').length, 0);
  v.partial('more');
  assert.equal(input.value, 'Before Hello world. more after');
  assert.equal(v.end(), 'Hello world.');
  assert.equal(input.value, 'Before Hello world. after', 'unfinished grey words are dropped, committed ones kept');
  assert.equal(doc.querySelector('.cl-mirror'), null);
  assert.equal(input.classList.contains('cl-dictating'), false);
  const v2 = w.CohereLive.createView(input);
  v2.start(); v2.final('gone'); v2.cancel();
  assert.equal(input.value, 'Before Hello world. after', 'cancel puts the box back');
});

function liveFakes(w) {
  const sockets = [], tracks = [];
  w.AudioContext = class { constructor() { this.sampleRate = 48000; this.audioWorklet = { addModule: async () => { } }; this.destination = {}; }
    resume() { return Promise.resolve(); } close() { return Promise.resolve(); }
    createMediaStreamSource() { return { connect() { }, disconnect() { } }; }
    createGain() { return { gain: { value: 1 }, connect() { }, disconnect() { } }; } };
  w.AudioWorkletNode = class { constructor() { w.__node = this; this.port = { postMessage: m => { if (m === 'finish') { this.port.onmessage({ data: new Float32Array(300).buffer }); this.port.onmessage({ data: 'finished' }); } } }; } connect() { } disconnect() { } };
  w.WebSocket = class { constructor(url) { this.url = url; this.readyState = 0; this.bufferedAmount = 0; this.sent = []; sockets.push(this); }
    open() { this.readyState = 1; this.onopen && this.onopen(); }
    send(t) { this.sent.push(JSON.parse(t)); } close() { this.readyState = 3; }
    receive(m) { this.onmessage({ data: JSON.stringify(m) }); } };
  Object.defineProperty(w.navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: async c => { w.__gum = c; const tr = { stopped: false, stop() { this.stopped = true; } }; tracks.push(tr); return { getTracks: () => [tr] }; } } });
  w.MediaRecorder = class { static isTypeSupported() { return true; } };
  w.__live = { sockets, tracks, dict: () => sockets.filter(x => /dictation=cohere/.test(x.url)) };
}
const liveStatusBody = { ok: true, cohere: { state: 'ready', installed: true, live: 'idle' } };

test('cohere live: offered only when the server says so; the choice is Cohere live beside batch Cohere', SKIP_HD, async t => {
  const a = await mkMicHarness(t, { status: liveStatusBody, live: liveFakes });
  assert.deepEqual([...a.doc.getElementById('dictation-engine').options].map(o => o.value), ['whisper', 'cohere', 'cohere-live']);
  assert.equal(a.doc.getElementById('dictation-engine').options[2].textContent, 'Cohere live');
  const b = await mkMicHarness(t, { status: { ok: true, cohere: { installed: true } }, live: liveFakes });
  assert.deepEqual([...b.doc.getElementById('dictation-engine').options].map(o => o.value), ['whisper', 'cohere'], 'an older server without live');
});

test('cohere live: tap streams 16 kHz audio, text grows grey then solid, tap finishes, text stays editable and is never sent', SKIP_HD, async t => {
  const h = await mkMicHarness(t, { status: liveStatusBody, live: liveFakes });
  const { doc, w } = h;
  const mic = doc.getElementById('mic'), input = doc.getElementById('input'), sel = doc.getElementById('dictation-engine');
  sel.value = 'cohere-live'; sel.dispatchEvent(new w.Event('change'));
  assert.equal(h.C.dict.engine, 'cohere-live');
  input.value = ''; mic.click();
  await until(() => w.__live.dict().length === 1);
  const ws = w.__live.dict()[0];
  assert.match(ws.url, /^ws:\/\/localhost\/ws\?dictation=cohere$/);
  assert.equal(w.__gum.audio.echoCancellation, true);
  assert.equal(input.readOnly, true);
  assert.equal(sel.disabled, true, 'the engine cannot change mid-dictation');
  w.__node.port.onmessage({ data: new Float32Array(2048).buffer });   // spoken before ready: held
  ws.open();
  assert.deepEqual(ws.sent[0], { op: 'start', sampleRate: 16000, mode: 'clean' });
  ws.receive({ type: 'listening' });
  assert.equal(ws.sent[1].op, 'audio', 'held audio goes out once listening');
  assert.equal(Buffer.from(ws.sent[1].pcm, 'base64').length, Math.floor(2048 / 3) * 4, 'resampled to 16 kHz float32');
  assert.ok(mic.classList.contains('recording'));
  ws.receive({ type: 'partial', text: 'hello wor' });
  assert.equal(input.value, 'hello wor');
  assert.ok(doc.querySelector('.cl-mirror .cl-live'));
  ws.receive({ type: 'final', text: 'Hello world.' });
  ws.receive({ type: 'partial', text: '' });
  input.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  mic.click();
  await until(() => ws.sent.some(m => m.op === 'stop'));
  assert.equal(ws.sent.at(-2).op, 'audio', 'the last block goes before stop');
  ws.receive({ type: 'final', text: 'And more' });
  ws.receive({ type: 'done' });
  assert.equal(input.value, 'Hello world. And more');
  assert.equal(input.readOnly, false);
  assert.equal(doc.querySelector('.cl-mirror'), null);
  assert.equal(w.__live.tracks[0].stopped, true, 'the microphone is released');
  assert.equal(sel.disabled, false);
  assert.equal(h.posts.filter(p => p.url === '/input').length, 0, 'never sent on its own');
});

test('cohere live: Esc cancels and puts the draft back; an error keeps the committed words', SKIP_HD, async t => {
  const h = await mkMicHarness(t, { status: liveStatusBody, live: liveFakes });
  const { doc, w } = h;
  const mic = doc.getElementById('mic'), input = doc.getElementById('input'), sel = doc.getElementById('dictation-engine');
  sel.value = 'cohere-live'; sel.dispatchEvent(new w.Event('change'));
  input.value = 'draft'; input.setSelectionRange(5, 5);
  mic.click();
  await until(() => w.__live.dict().length === 1);
  let ws = w.__live.dict()[0]; ws.open(); ws.receive({ type: 'listening' });
  ws.receive({ type: 'final', text: 'words' });
  assert.equal(input.value, 'draft words');
  doc.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(input.value, 'draft');
  assert.ok(ws.sent.some(m => m.op === 'cancel'));
  assert.equal(input.readOnly, false);
  mic.click();
  await until(() => w.__live.dict().length === 2);
  ws = w.__live.dict()[1]; ws.open(); ws.receive({ type: 'listening' });
  ws.receive({ type: 'final', text: 'kept words' });
  ws.receive({ type: 'error', error: 'Audio connection stalled' });
  assert.equal(input.value, 'draft kept words');
  assert.equal(input.readOnly, false);
  const x = await mkMicHarness(t, { status: liveStatusBody, live: liveFakes });
  const s2 = x.w.CohereLive.createSession({ input: x.doc.getElementById('input'), connect: async () => 'ws://x', workletUrl: '/w.js' });
  assert.equal(s2.setMode('listening'), false, 'an illegal move is refused');
  assert.equal(s2.mode, 'idle');
});

test('council /ws: a Hub live ticket opens Cohere live only — single use, Origin bound, never the event stream', async t => {
  const crypto = await import('node:crypto');
  const { mintTicket } = await import('../frontends/shared/live-ticket.mjs');
  const { wsConnect } = await import('../frontends/plugin/test/ws-client.mjs');
  const port = await freePort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'council-'));
  const secrets = path.join(root, 'secrets'); fs.mkdirSync(secrets);
  const key = { key_id: '0a1b2c3d', secret: crypto.randomBytes(32).toString('base64url'), hub_origin: 'https://hub.example', publish: 'drafts-only' };
  fs.writeFileSync(path.join(secrets, 'hub-link.json'), JSON.stringify(key));
  const s = await startServer({ hosted: true, env: { BOTFERENCE_SECRETS_DIR: secrets, BOTFERENCE_COHERE_HOME: path.join(root, 'no-cohere') } });
  t.after(() => s.stop ? s.stop() : s.proc?.kill());
  const p = s.port;
  const ticket = mintTicket(key, key.hub_origin);
  const ok = await wsConnect({ port: p, path: `/ws?dictation=cohere&ticket=${ticket}`, headers: { Origin: key.hub_origin } });
  assert.equal(ok.status, 101);
  ok.send(JSON.stringify({ op: 'start', sampleRate: 16000 }));
  await until(() => ok.messages.length > 0, 5000);
  assert.equal(ok.messages[0].type, 'error', 'no Cohere installed in this rig: a clear error, not a crash');
  const again = await wsConnect({ port: p, path: `/ws?dictation=cohere&ticket=${ticket}`, headers: { Origin: key.hub_origin } });
  assert.equal(again.status, 401, 'single use');
  const wrongOrigin = await wsConnect({ port: p, path: `/ws?dictation=cohere&ticket=${mintTicket(key, key.hub_origin)}`, headers: { Origin: 'https://evil.example' } });
  assert.equal(wrongOrigin.status, 401);
  const events = await wsConnect({ port: p, path: `/ws?ticket=${mintTicket(key, key.hub_origin)}`, headers: { Origin: key.hub_origin } });
  assert.equal(events.status, 401, 'a ticket never opens the event stream');
  const noCookie = await wsConnect({ port: p, path: '/ws?dictation=cohere' });
  assert.equal(noCookie.status, 401, 'without a ticket the usual cookie gate applies');
});

// ------------------------------------------------------ the Artifacts section

// A harness whose network is a tiny fake of the three routes the section
// uses: files on `disk` are present, everything else is missing; reviews are
// kept in `reviewed` like the server keeps them with the chat.
async function mkArtifactHarness(t, disk = []) {
  const h = await mkHarness(t);
  const reviewed = {};
  const levels = {};
  const reply = body => ({ ok: true, status: 200, json: async () => body });
  h.w.fetch = async (url, opts = {}) => {
    const body = opts.body ? JSON.parse(opts.body) : {};
    if (url === '/artifacts/check') {
      const files = {};
      for (const p of body.paths) files[p] = { file: disk.includes(p) ? 'present' : 'missing', rel: p };
      return reply({ ok: true, files });
    }
    if (String(url).startsWith('/artifact-reviews')) {
      if (body.level !== undefined) {
        if (body.level === 'auto') delete levels[body.path]; else levels[body.path] = body.level;
        h.levelPosts.push(body);
      } else if (body.state === 'reviewed') reviewed[body.path] = body.n;
      else if (body.state === 'unreviewed') delete reviewed[body.path];
      return reply({ ok: true, reviewed: { ...reviewed }, levels: { ...levels } });
    }
    return reply({ ok: true });
  };
  h.reviewed = reviewed;
  h.levels = levels;
  h.levelPosts = [];
  h.C.handle({ type: 'hello', bridge_id: 'b1' });
  h.C.handle({ type: 'replay_done' });
  h.said = (speaker, text) => h.C.handle({ type: 'room', speaker, text });
  h.agentSaid = (id, text, by = 'claude') => h.C.handle({
    type: 'room', speaker: 'agent', text, stream_id: `${id}:card`,
    agent: { id, card: 'report', summoned_by: by, label: 'Claude Opus 5.5 (high)', status: 'done', elapsed_s: 30, started_at: 1700000000 },
  });
  h.settle = () => new Promise(r => setTimeout(r, 20));
  h.rows = () => [...h.doc.querySelectorAll('#artifacts-body .art-row')];
  return h;
}
const AD = 'projects/demo/artifacts';

test('artifacts: the list comes from declarations by both bots and by an agent, newest first, each with its author (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t, [`${AD}/page.html`, `${AD}/plot.png`, `${AD}/deck/index.html`, `${AD}/data.csv`]);
  h.said('claude', `Made the page.\nartifact: ${AD}/page.html`);
  h.said('codex', `The plot.\n\`artifact: ${AD}/plot.png\``);
  h.said('claude', 'Summoning.\nsummon: build the deck');
  h.agentSaid('s1:agent:1', `Built.\nartifact: ${AD}/deck/index.html\n- artifact: ${AD}/data.csv`);
  h.said('claude', 'Notes:\n```\nartifact: projects/demo/artifacts/in-a-fence.html\n```\nartifact: an idea worth keeping');
  await h.settle();
  assert.deepEqual([...h.C.artifactRows().map(r => r.key)],
    [`${AD}/data.csv`, `${AD}/deck/index.html`, `${AD}/plot.png`, `${AD}/page.html`]);
  const by = Object.fromEntries(h.C.artifactRows().map(r => [r.key.split('/').pop(), r.by + (r.summoner ? ':' + r.summoner : '')]));
  assert.deepEqual(by, { 'data.csv': 'agent:claude', 'index.html': 'agent:claude', 'plot.png': 'codex', 'page.html': 'claude' });
  // data.csv is data: the guess puts it under supporting, which is shut
  assert.equal(h.rows().length, 3);
  assert.match(h.doc.querySelector('.art-divider[data-band="supporting"]').textContent, /supporting · 1/);
  h.doc.querySelector('.art-divider[data-band="supporting"]').click();
  assert.equal(h.rows().length, 4);
  const row = name => h.rows().find(r => r.dataset.key.endsWith('/' + name));
  assert.match(row('data.csv').querySelector('.art-meta').textContent, /agent · summoned by Claude/);
  assert.match(row('plot.png').querySelector('.art-meta').textContent, /^Codex/);
  assert.equal(h.doc.getElementById('artifacts-sec').hidden, false);
  assert.match(h.doc.getElementById('artifacts-meta').textContent, /^0 of 3 reviewed/);
  // each row opens the file through /files/, in a new tab
  const a = row('page.html').querySelector('a.art-name');
  assert.equal(a.getAttribute('href'), `/files/${AD}/page.html`);
  assert.equal(a.getAttribute('target'), '_blank');
});

test('artifacts: a file declared again is one row, moved to the latest position under its newest author (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t, [`${AD}/a.html`, `${AD}/b.html`]);
  h.said('claude', `artifact: ${AD}/a.html`);
  h.said('claude', `artifact: ${AD}/b.html`);
  h.said('codex', `A second version.\nartifact: ./${AD}/a.html`);
  await h.settle();
  const rows = h.C.artifactRows();
  assert.deepEqual(JSON.parse(JSON.stringify(rows.map(r => [r.key, r.n, r.by]))), [[`${AD}/a.html`, 2, 'codex'], [`${AD}/b.html`, 1, 'claude']]);
  assert.equal(h.rows().length, 2);
});

test('artifacts: reviewed, then declared again, is unreviewed again; the review is kept on the server (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t, [`${AD}/a.html`]);
  h.said('claude', `artifact: ${AD}/a.html`);
  await h.settle();
  const box = () => h.rows()[0].querySelector('input[type=checkbox]');
  assert.equal(h.rows()[0].dataset.state, 'unreviewed');
  box().checked = true;
  box().dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await h.settle();
  assert.deepEqual(h.reviewed, { [`${AD}/a.html`]: 1 });
  assert.equal(h.rows()[0].dataset.state, 'reviewed');
  assert.match(h.doc.getElementById('artifacts-meta').textContent, /1 of 1 reviewed/);
  // another bot hands in a new version: the review no longer covers it
  h.said('codex', `Revised.\nartifact: ${AD}/a.html`);
  await h.settle();
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].dataset.state, 'unreviewed');
  assert.equal(box().checked, false);
  // reviewing the new version records the new count
  box().checked = true;
  box().dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await h.settle();
  assert.deepEqual(h.reviewed, { [`${AD}/a.html`]: 2 });
  assert.equal(h.rows()[0].dataset.state, 'reviewed');
  // a page opened elsewhere learns the record and shows the same state
  h.C.setArtifactReviews({ [`${AD}/a.html`]: 2 });
  h.C.renderArtifacts();
  assert.equal(h.rows()[0].dataset.state, 'reviewed');
});

test('artifacts: a missing file is shown as missing, is not a link and cannot be ticked (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t, [`${AD}/here.html`]);
  h.said('claude', `artifact: ${AD}/here.html\nartifact: ${AD}/gone.html`);
  await h.settle();
  const [gone, here] = h.rows();
  assert.equal(gone.dataset.file, 'missing');
  assert.equal(gone.querySelector('a'), null);
  assert.match(gone.querySelector('.art-meta').textContent, /^missing/);
  assert.equal(gone.querySelector('input').disabled, true);
  assert.equal(here.dataset.file, 'present');
  assert.ok(here.querySelector('a.art-name'));
});

test('artifacts: the empty section says so quietly; no badge, no counter outside the section meta (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t);
  h.said('claude', 'Nothing to hand over yet.');
  assert.equal(h.doc.getElementById('artifacts-sec').hidden, true);
  h.doc.querySelector('[data-apview="artifacts"]').click();
  assert.equal(h.doc.getElementById('agents-body').getAttribute('data-view'), 'artifacts');
  assert.equal(h.doc.getElementById('artifacts-none').hidden, false);
  assert.equal(h.doc.querySelector('[data-apview="artifacts"] .task-dot'), null);
});

test('artifacts: the state moves through one function, and an illegal move is refused (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await mkHarness(t);
  assert.deepEqual([...C.ARTIFACT_STATES], ['unreviewed', 'reviewed']);
  const rec = { state: 'unreviewed', file: 'present' };
  assert.equal(C.setArtifactState(rec, 'reviewed'), true);
  assert.equal(rec.state, 'reviewed');
  assert.equal(C.setArtifactState(rec, 'reviewed'), false, 'already there');
  assert.equal(C.setArtifactState(rec, 'seen'), false, 'not a state');
  assert.equal(rec.state, 'reviewed');
  assert.equal(C.setArtifactState(rec, 'unreviewed'), true);
  const gone = { state: 'unreviewed', file: 'missing' };
  assert.equal(C.setArtifactState(gone, 'reviewed'), false, 'nothing to review');
  assert.equal(gone.state, 'unreviewed');
  const rec2 = { state: 'unreviewed', file: 'unchecked' };
  assert.equal(C.setArtifactFile(rec2, 'present'), true);
  assert.equal(C.setArtifactFile(rec2, 'unchecked'), false, 'a checked file is never unchecked');
  assert.equal(C.setArtifactFile(rec2, 'lost'), false);
  assert.equal(rec2.file, 'present');
  assert.deepEqual(JSON.parse(JSON.stringify(C.artifactDecls('artifact: a/b.html\nartifact: **a/b.html**\n**artifact:** [x](/files/c/d.png)\nartifact: no path here'))),
    [{ path: 'a/b.html', level: '' }, { path: 'c/d.png', level: '' }]);
});

test('artifacts: /artifacts/check reuses the /files/ path rule; reviews are kept per chat and refuse illegal moves', async t => {
  const s = await startServer({ noauth: true });
  t.after(() => s.stop());
  const dir = path.join(s.root, 'projects', 'demo', 'artifacts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'plot.html'), '<p>x</p>');
  fs.mkdirSync(path.join(s.root, '.botference'), { recursive: true });
  fs.writeFileSync(path.join(s.root, '.botference', 'secret.txt'), 'k');
  const post = (p, body) => fetch(`${s.base}${p}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const rel = 'projects/demo/artifacts/plot.html';
  const check = await (await post('/artifacts/check', {
    paths: [rel, `/files/${rel}`, path.join(s.root, rel), 'projects/demo/artifacts/nope.html',
      '.botference/secret.txt', '../outside.txt', '/etc/hosts', 'projects/demo/artifacts'],
  })).json();
  assert.deepEqual(check.files[rel], { file: 'present', rel });
  assert.deepEqual(check.files[`/files/${rel}`], { file: 'present', rel });
  assert.deepEqual(check.files[path.join(s.root, rel)], { file: 'present', rel });
  assert.equal(check.files['projects/demo/artifacts/nope.html'].file, 'missing');
  assert.equal(check.files['.botference/secret.txt'].file, 'unserved');
  assert.equal(check.files['../outside.txt'].file, 'unserved');
  assert.equal(check.files['/etc/hosts'].file, 'unserved');
  assert.equal(check.files['projects/demo/artifacts'].file, 'missing', 'a folder is not a file');
  // a file the check calls present is a file /files/ serves; unserved is refused there too
  assert.equal((await fetch(`${s.base}/files/${rel}`)).status, 200);
  assert.equal((await fetch(`${s.base}/files/.botference/secret.txt`)).status, 403);

  const chat = 'chat-one';
  const get = async c => (await (await fetch(`${s.base}/artifact-reviews?chat=${c}`)).json()).reviewed;
  assert.deepEqual(await get(chat), {});
  let r = await post('/artifact-reviews', { chat, path: rel, state: 'reviewed', n: 1 });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).reviewed, { [rel]: 1 });
  assert.deepEqual(await get(chat), { [rel]: 1 });
  assert.deepEqual(await get('chat-two'), {}, 'reviews belong to one chat');
  const refused = async (body, why) => {
    const x = await post('/artifact-reviews', { chat, ...body });
    assert.equal(x.status, 409, why);
    assert.deepEqual((await x.json()).reviewed, { [rel]: 1 }, 'a refusal leaves the record alone');
  };
  await refused({ path: rel, state: 'reviewed', n: 1 }, 'already reviewed');
  await refused({ path: rel, state: 'seen', n: 1 }, 'not a state');
  await refused({ path: 'projects/demo/artifacts/nope.html', state: 'reviewed', n: 1 }, 'missing file');
  await refused({ path: '.botference/secret.txt', state: 'reviewed', n: 1 }, 'unserved file');
  await refused({ path: rel, state: 'reviewed' }, 'no declaration count');
  await refused({ path: 'projects/demo/artifacts/other.html', state: 'unreviewed' }, 'never reviewed');
  assert.equal((await post('/artifact-reviews', { chat: '../x', path: rel, state: 'reviewed', n: 1 })).status, 400);
  // declared again: the page asks for the new count
  r = await post('/artifact-reviews', { chat, path: rel, state: 'reviewed', n: 2 });
  assert.deepEqual((await r.json()).reviewed, { [rel]: 2 });
  r = await post('/artifact-reviews', { chat, path: rel, state: 'unreviewed' });
  assert.deepEqual((await r.json()).reviewed, {});
  assert.deepEqual(await get(chat), {});
});


const MOON = 'projects/p/artifacts/moon';
const moonFiles = () => {
  const f = [];
  for (let i = 1; i <= 5; i++) f.push(`${MOON}/architecture-review/0${i}.md`);
  for (let i = 1; i <= 4; i++) f.push(`${MOON}/powered-settlement/doc${i}.md`, `${MOON}/powered-settlement/data${i}.json`);
  f.push(`${MOON}/powered-settlement/solve.py`, `${MOON}/moon-slides/a.html`, `${MOON}/moon-slides/b.html`,
    `${MOON}/moon-slides/src/a.html`, `${MOON}/moon-slides/src/b.html`, `${MOON}/moon-slides/src/build.cjs`, `${MOON}/moon-slides/src/x.cjs`,
    `${MOON}/landing-history/places.json`, `${MOON}/landing-history/sources.md`,
    `${MOON}/wide-lander-research/one.md`, `${MOON}/wide-lander-research/two.md`, `${MOON}/wide-lander-research/page.html`,
    `${MOON}/terrain-study/index.html`, `${MOON}/terrain-study/method.md`,
    `${MOON}/history-check-run/s1.png`, `${MOON}/history-check-run/s2.jpg`, `${MOON}/geometry-browser-review/run-shots.sh`,
    'scratch/chat-1/browser/page.png', 'work/artifacts/overview.png', 'work/scratch/x.md', `${MOON}/notes-and-log.md`);
  return f;
};

test('artifacts: the guess is one pure function of the path (the Moon-like shapes)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await mkHarness(t);
  const g = C.artifactGuess;
  assert.deepEqual([...C.ARTIFACT_LEVELS], ['primary', 'supporting', 'working']);
  const counts = { primary: 0, supporting: 0, working: 0 };
  for (const f of moonFiles()) counts[g(f)]++;
  assert.deepEqual(counts, { primary: 17, supporting: 7, working: 10 });
  const is = (lv, ...fs_) => fs_.forEach(f => assert.equal(g(f), lv, f));
  is('primary', `${MOON}/architecture-review/01.md`, `${MOON}/moon-slides/a.html`, 'x/deck.pdf', 'x/s.pptx', 'x/d.docx', 'x/f.svg', 'work/artifacts/overview.png');
  is('supporting', 'x/data.json', 'x/t.csv', 'x/t.tsv', 'x/c.yaml', 'x/c.yml', 'x/n.txt', 'x/refs.bib', 'x/sources.md', 'x/notes.md', 'x/run-log.md', 'x/README.md', 'x/CHANGELOG.md');
  is('working', 'x/scratch/a.md', 'work/scratch/a.json', 'x/src/a.html', 'x/shots/a.pdf', 'x/checks/a.md', 'x/browser-run/a.html', 'x/run.sh', 'x/a.cjs', 'x/a.mjs', 'x/a.js', 'x/a.py',
    'x/history-check-run/a.png', 'x/browser/a.webp');
});

test('artifacts: level order is owner > declarer > guess; the bracket marker is parsed and the path is clean (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t, [`${AD}/a.md`, `${AD}/b.html`, `${AD}/data.json`]);
  assert.deepEqual(JSON.parse(JSON.stringify(h.C.artifactDecls(`artifact[Supporting]: ${AD}/data.json\n- artifact[working]: \`${AD}/x.png\`\nartifact[bogus]: ${AD}/y.md`))),
    [{ path: `${AD}/data.json`, level: 'supporting' }, { path: `${AD}/x.png`, level: 'working' }, { path: `${AD}/y.md`, level: '' }]);
  h.said('claude', `artifact: ${AD}/a.md\nartifact[working]: ${AD}/b.html\nartifact[primary]: ${AD}/data.json`);
  await h.settle();
  const lv = () => Object.fromEntries(h.C.artifactRows().map(r => [r.key.split('/').pop(), r.level]));
  // declarer beats the guess (json would be supporting, html primary)
  assert.deepEqual(lv(), { 'a.md': 'primary', 'b.html': 'working', 'data.json': 'primary' });
  // the latest STATED level wins; a plain redeclaration keeps it
  h.said('codex', `artifact[supporting]: ${AD}/data.json\nartifact: ${AD}/b.html`);
  await h.settle();
  assert.deepEqual(lv(), { 'a.md': 'primary', 'b.html': 'working', 'data.json': 'supporting' });
  // the owner beats the declarer
  h.C.setArtifactLevels({ [`${AD}/data.json`]: 'primary' });
  h.C.renderArtifacts();
  assert.equal(lv()['data.json'], 'primary');
});

test('artifacts: bands (primary open and counted; supporting and working shut with totals), and a folder split across bands (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const files = moonFiles();
  const h = await mkArtifactHarness(t, files);
  for (const f of files) h.said('claude', `artifact: ${f}`);
  await h.settle();
  const dividers = [...h.doc.querySelectorAll('.art-divider')].map(d => d.textContent.replace('▾', ''));
  assert.deepEqual(dividers, ['primary · 17', 'supporting · 7', 'working files · 10']);
  assert.equal(h.doc.getElementById('artifacts-meta').textContent, '0 of 17 reviewed');
  assert.equal(h.doc.querySelectorAll('.art-band[data-level="supporting"][data-fold="closed"]').length, 1);
  assert.equal(h.rows().length, 17, 'only the primary band is drawn until another is opened');
  // powered-settlement appears in primary (4 md) with its json in supporting and its .py in working
  const head = lv => [...h.doc.querySelectorAll(`.art-band[data-level="${lv}"] .art-ghead`)].map(g => g.textContent);
  assert.ok(head('primary').some(t => /^▾powered-settlement · 0 of 4 reviewed$/.test(t)));
  h.doc.querySelector('.art-divider[data-band="supporting"]').click();
  assert.ok(head('supporting').some(t => /^▾powered-settlement · 4 files$/.test(t)));
  assert.equal(h.rows().length, 17 + 7);
  assert.equal(h.doc.getElementById('artifacts-meta').textContent, '0 of 17 reviewed', 'supporting is not part of the count');
  // fold memory: the band stays open across renders; an illegal fold move is refused
  assert.equal(h.C.artifactFold('band|supporting', 'closed'), 'open');
  assert.equal(h.C.setArtifactFold('band|supporting', 'closed', 'open'), false);
  assert.equal(h.C.setArtifactFold('band|supporting', 'closed', 'ajar'), false);
  assert.deepEqual([...h.C.ARTIFACT_FOLDS], ['open', 'closed']);
  assert.deepEqual([...h.C.artifactGroupNames(['a/topic/review', 'b/topic/review', 'c/other'])], ['a/topic/review', 'b/topic/review', 'other']);
});

test('artifacts: moving a file saves to the server, a redeclaration keeps the level but clears the tick, an unknown level is refused (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const h = await mkArtifactHarness(t, [`${AD}/a.md`]);
  h.said('claude', `artifact: ${AD}/a.md`);
  await h.settle();
  const pick = v => {
    const sel = h.doc.querySelector('select.art-level');
    sel.value = v;
    sel.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  };
  // review it, then move it to supporting
  const box = h.doc.querySelector('input[type=checkbox]');
  box.checked = true; box.dispatchEvent(new h.w.Event('change', { bubbles: true }));
  await h.settle();
  assert.equal(h.rows()[0].dataset.state, 'reviewed');
  pick('supporting');
  await h.settle();
  assert.deepEqual(h.levelPosts.map(p => p.level), ['supporting']);
  assert.deepEqual(h.levels, { [`${AD}/a.md`]: 'supporting' });
  assert.equal(h.rows().length, 0, 'it left the primary band');
  assert.equal(h.doc.getElementById('artifacts-meta').textContent, '');
  h.doc.querySelector('.art-divider[data-band="supporting"]').click();
  assert.equal(h.rows()[0].dataset.state, 'reviewed');
  // declared again, by a bot that says "primary": the owner's level stays, the tick goes
  h.said('codex', `artifact[primary]: ${AD}/a.md`);
  await h.settle();
  assert.equal(h.C.artifactRows()[0].level, 'supporting');
  assert.equal(h.rows()[0].dataset.state, 'unreviewed');
  // moving to the level it is on, or to one that does not exist, never reaches the server
  const before = h.levelPosts.length;
  pick('supporting');
  h.C.setArtifactLevels(h.levels);
  assert.equal(h.C.setArtifactLevel({ level: 'working' }, 'bogus'), false);
  assert.equal(h.C.setArtifactLevel({ level: 'working' }, 'working'), false);
  assert.equal(h.levelPosts.length, before);
  // the owner can hand it back to automatic
  pick('auto');
  await h.settle();
  assert.deepEqual(h.levels, {});
  assert.equal(h.C.artifactRows()[0].level, 'primary', 'back to the declarer\'s word');
});

test('summon marker: a levelled artifact line ends a brief (happy-dom)',
  { skip: HAPPY ? false : 'happy-dom not installed (cd tests && npm install)' }, async t => {
  const { C } = await mkHarness(t);
  const b = C.summonBriefs('summon: build the page\nsave it in a/\nartifact[primary]: a/b.html\nartifact[working]: a/c.png');
  assert.deepEqual([...b], ['build the page save it in a/']);
});

test('artifacts: the server keeps the owner\'s level with the reviews and refuses illegal moves', async t => {
  const s = await startServer({ noauth: true });
  t.after(() => s.stop());
  const post = body => fetch(`${s.base}/artifact-reviews`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat: 'chat-lv', ...body }),
  });
  const get = async () => (await (await fetch(`${s.base}/artifact-reviews?chat=chat-lv`)).json());
  const f = 'a/b.md';
  let r = await post({ path: f, level: 'working' });
  assert.equal(r.status, 200);
  assert.deepEqual((await r.json()).levels, { [f]: 'working' });
  assert.deepEqual((await get()).levels, { [f]: 'working' });
  assert.equal((await post({ path: f, level: 'working' })).status, 409, 'already there');
  assert.equal((await post({ path: f, level: 'huge' })).status, 409, 'not a level');
  assert.equal((await post({ path: 'c/d.md', level: 'auto' })).status, 409, 'nothing to reset');
  assert.deepEqual((await get()).levels, { [f]: 'working' });
  r = await post({ path: f, level: 'auto' });
  assert.deepEqual((await r.json()).levels, {});
  assert.deepEqual((await get()).reviewed, {}, 'reviews are a separate record in the same file');
});

// ------------------------------------------------------------ Cloudflare Access sign-in (one login, no second prompt)

{
  const { makeKey, mint, keyServer, TEAM, AUD, OWNER, ADA } = await import('../frontends/plugin/test/access-fake.mjs');
  const { createServiceAuth, parseServiceSettings, AUTH_MODES, AccessConfigError } = await import('../frontends/shared/access-verify.mjs');
  const key = makeKey('k1'), other = makeKey('k1');
  const keys = await keyServer([key]);
  const TUNNEL = { 'cf-connecting-ip': '203.0.113.9', 'cf-ray': 'test-ray' };   // what cloudflared's hop always carries
  const via = (token, extra = {}) => ({ ...TUNNEL, ...(token ? { 'cf-access-jwt-assertion': token } : {}), ...extra });
  const nowS = () => Math.floor(Date.now() / 1000);
  const settings = { auth: 'access', team: TEAM, aud: AUD, owner_emails: [OWNER], certs_url_for_tests: keys.url };
  const accessCouncil = t => startServer({ hosted: true, access: settings }).then(s => { t.after(s.stop); return s; });
  const basic = pw => ({ authorization: `Basic ${Buffer.from(`x:${pw}`).toString('base64')}` });

  test('access mode: a valid Access token for an owner email signs in with no password (HTTP, POST, WebSocket)', async t => {
    const s = await accessCouncil(t);
    const h = via(mint(key));
    assert.equal((await fetch(`${s.base}/presence`, { headers: h })).status, 200);
    const ok = await post(s.base, '/input', { text: '/status' }, h);
    assert.deepEqual(await ok.json(), { ok: true });
    const { wsConnect } = await import('./fixtures/ws-client.mjs');
    const c = await wsConnect({ host: '127.0.0.1', port: s.port, headers: h });
    t.after(() => c.close());
    await c.next(e => e.type === 'hello');
    await assert.rejects(wsConnect({ host: '127.0.0.1', port: s.port, headers: via(null) }), /401/);
  });

  test('access mode: no token, a wrong audience, a wrong issuer, an expired token, a bad signature, a service token, or a person who is not an owner are refused with no password page', async t => {
    const s = await accessCouncil(t);
    const cases = {
      'no token': null,
      'wrong audience': mint(key, { aud: ['some-other-aud-tag-0123'] }),
      'wrong issuer': mint(key, { iss: 'https://elsewhere.example.test' }),
      'expired': mint(key, { exp: nowS() - 30, iat: nowS() - 3600, nbf: nowS() - 3600 }),
      'bad signature': mint(other),
      'service token': mint(key, { email: undefined, identity_nonce: undefined, common_name: 'client-id.access' }),
      'not an owner email': mint(key, { email: ADA }),
      'garbage': 'not.a.token',
    };
    for (const [name, token] of Object.entries(cases)) {
      const json = await fetch(`${s.base}/presence`, { headers: via(token) });
      assert.equal(json.status, 401, name);
      const page = await fetch(`${s.base}/`, { headers: via(token, { accept: 'text/html' }) });
      assert.equal(page.status, 401, name);
      assert.doesNotMatch(await page.text(), /password/i, `${name}: no password page behind Access`);
      const inp = await post(s.base, '/input', { text: 'hi' }, via(token));
      assert.equal(inp.status, 401, name);
    }
  });

  test('access mode: through the tunnel the password is no way in (Authorization, login form, cookie), and a token does not need one', async t => {
    const s = await accessCouncil(t);
    assert.equal((await fetch(`${s.base}/presence`, { headers: via(null, basic('test-pw')) })).status, 401);
    const login = await fetch(`${s.base}/auth`, { method: 'POST', body: 'password=test-pw&next=%2F', redirect: 'manual',
      headers: { ...TUNNEL, 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(login.status, 401);
    assert.equal(login.headers.get('set-cookie'), null);
    // a cookie minted on the machine itself is not honoured through the tunnel
    const local = await fetch(`${s.base}/auth`, { method: 'POST', body: 'password=test-pw&next=%2F', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    const cookie = local.headers.get('set-cookie').split(';')[0];
    assert.equal((await fetch(`${s.base}/presence`, { headers: via(null, { cookie }) })).status, 401);
  });

  test('access mode: this machine is unchanged (the password page, the cookie and Authorization all still work on 127.0.0.1)', async t => {
    const s = await accessCouncil(t);
    const gate = await fetch(`${s.base}/`, { headers: { accept: 'text/html' } });
    assert.equal(gate.status, 401);
    assert.match(await gate.text(), /password-protected/);
    assert.equal((await fetch(`${s.base}/presence`)).status, 401);
    assert.equal((await fetch(`${s.base}/presence`, { headers: basic('test-pw') })).status, 200);
    assert.equal((await fetch(`${s.base}/presence`, { headers: basic('wrong') })).status, 401);
    const good = await fetch(`${s.base}/auth`, { method: 'POST', body: 'password=test-pw&next=%2F', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' } });
    assert.equal(good.status, 303);
    assert.equal((await fetch(`${s.base}/presence`, { headers: { cookie: good.headers.get('set-cookie').split(';')[0] } })).status, 200);
  });

  test('access mode: /transcribe keeps its own Authorization credential through the tunnel, and nothing else does', async t => {
    const s = await accessCouncil(t);
    const send = (url, headers) => post(s.base, url, {}, headers);
    assert.equal((await send('/transcribe', via(null))).status, 401);
    assert.equal((await send('/transcribe', via(null, basic('wrong')))).status, 401);
    assert.notEqual((await send('/transcribe', via(null, basic('test-pw')))).status, 401, 'reaches the endpoint (its own 400 for an empty body)');
    assert.equal((await send('/input', via(null, basic('test-pw')))).status, 401);
    assert.equal((await send('/dictation/transcribe', via(null, basic('test-pw')))).status, 401);
  });

  test('password mode is as before: a hosted council with no access file ignores a token and still wants the password', async t => {
    const s = await startServer({ hosted: true, env: { ACCESS_TEST_CERTS: '1' } });
    t.after(s.stop);
    assert.equal((await fetch(`${s.base}/presence`, { headers: via(mint(key)) })).status, 401);
    const gate = await fetch(`${s.base}/`, { headers: { accept: 'text/html' } });
    assert.match(await gate.text(), /password-protected/);
    assert.equal((await fetch(`${s.base}/presence`, { headers: via(null, basic('test-pw')) })).status, 200);
  });

  test('the auth mode is one named list, changed by one function that refuses an unknown or illegal mode', () => {
    assert.deepEqual([...AUTH_MODES], ['open', 'password', 'access']);
    const a = createServiceAuth({ mode: 'password' });
    assert.equal(a.mode(), 'password');
    assert.throws(() => a.setMode('either'), AccessConfigError);
    assert.throws(() => a.setMode(undefined), AccessConfigError);
    assert.throws(() => a.setMode('access'), AccessConfigError, 'access needs its settings');
    assert.equal(a.mode(), 'password', 'a refused move changes nothing');
    const cfg = parseServiceSettings({ auth: 'access', team: TEAM, aud: AUD, owner_emails: [OWNER] }).config;
    assert.equal(a.setMode('access', cfg), 'access');
    assert.throws(() => a.setMode('open'), AccessConfigError, 'access never becomes open');
    assert.equal(a.setMode('password'), 'password');
    assert.throws(() => createServiceAuth({ mode: 'bogus' }), AccessConfigError);
    // the settings file may ask for password or access, never open, and access needs all three values
    assert.throws(() => parseServiceSettings({ auth: 'open' }), AccessConfigError);
    assert.throws(() => parseServiceSettings({ auth: 'access', team: TEAM, aud: AUD }), /owner_emails/);
    assert.throws(() => parseServiceSettings({ auth: 'access', aud: AUD, owner_emails: [OWNER] }), /team/);
    assert.throws(() => parseServiceSettings({ auth: 'access', team: TEAM, owner_emails: [OWNER] }), /aud/);
    assert.equal(parseServiceSettings({}).mode, 'password');
  });

  test.after?.(() => keys.close());
}
