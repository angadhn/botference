// botference see: headless screenshots for agents. Verifies the URL and
// :port target forms, viewport control, and error paths. Skips wholesale
// when no Chrome/Chromium is installed (CI without a browser).
//
// The launcher is spawned ASYNCHRONOUSLY: the test's own HTTP server runs
// in this process, so a synchronous spawn would block the event loop and
// deadlock Chrome waiting on a page the server can never send.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BOTFERENCE = path.join(HOME, 'botference');

// The browser is chosen in ONE place for every browser test (frontends/plugin/test/test-browser.mjs: BFP_TEST_BROWSER, else the Playwright Chrome for Testing,
// else none): never an installed Brave or Chrome. `botference see` is handed it as BOTFERENCE_CHROME, the variable it looks at first.
import { browserPath } from '../frontends/plugin/test/test-browser.mjs';
const CHROME = !!browserPath;

function freePort() {
  return new Promise(resolve => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

// async spawn: resolves {status, stdout, stderr}, never rejects on rc≠0
function see(args, opts = {}) {
  return new Promise(resolve => {
    execFile(BOTFERENCE, ['see', ...args], { encoding: 'utf8', timeout: 90_000, ...opts, env: { ...process.env, ...(browserPath ? { BOTFERENCE_CHROME: browserPath } : {}), ...(opts.env || {}) } },
      (err, stdout, stderr) => resolve({ status: err ? (err.code ?? 1) : 0, stdout, stderr }));
  });
}

function serve(port, html) {
  return new Promise(resolve => {
    const srv = http.createServer((_q, rs) => {
      rs.writeHead(200, { 'content-type': 'text/html' }).end(html);
    });
    srv.listen(port, '127.0.0.1', () => resolve(srv));
  });
}

test('see renders a URL at phone + desktop viewports by default',
  { skip: CHROME ? false : 'no headless browser (set BFP_TEST_BROWSER)' }, async t => {
  const port = await freePort();
  const srv = await serve(port, '<body style="background:#d97757"><h1>seen</h1></body>');
  t.after(() => srv.close());
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'see-'));

  const r = await see([`http://127.0.0.1:${port}/`, 'unit', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(out).sort();
  assert.equal(files.length, 2, 'one PNG per default viewport');
  assert.ok(files.some(f => f.includes('-unit-390x844.png')), 'phone shot named by label+viewport');
  assert.ok(files.some(f => f.includes('-unit-1440x900.png')), 'desktop shot');
  for (const f of files) {
    assert.ok(fs.statSync(path.join(out, f)).size > 1000, `${f} is a real render, not an empty file`);
  }
  // the paths are printed for the agent to read back
  assert.equal((r.stdout.match(/^wrote: /gm) || []).length, 2);
});

test('see accepts a bare :port and a single custom viewport',
  { skip: CHROME ? false : 'no headless browser (set BFP_TEST_BROWSER)' }, async t => {
  const port = await freePort();
  const srv = await serve(port, '<h1>port form</h1>');
  t.after(() => srv.close());
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'see-'));

  const r = await see([`:${port}`, 'portform', '--viewport', '500x500', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(out);
  assert.equal(files.length, 1, 'custom viewport replaces the defaults');
  assert.match(files[0], /-portform-500x500\.png$/);
});

test('a phone viewport narrower than 500 px yields a PNG of exactly that size',
  { skip: CHROME ? false : 'no headless browser (set BFP_TEST_BROWSER)' }, async t => {
  // Headless Chrome will not make a window narrower than 500 px; a plain
  // --window-size=390,844 shot is a 500 px layout cut off at the right.
  // see emulates the phone screen instead, so the PNG (and the page's
  // innerWidth) match the request.
  const port = await freePort();
  const seen = []; // the page reports the size it laid out at
  const srv = await new Promise(resolve => {
    const s = http.createServer((q, rs) => {
      if (q.url.startsWith('/size?')) { seen.push(q.url.slice(6)); rs.end(); return; }
      rs.writeHead(200, { 'content-type': 'text/html' }).end(
        '<meta name="viewport" content="width=device-width,initial-scale=1"><body style="margin:0;background:#d97757"><script>fetch("/size?"+innerWidth+"x"+innerHeight)</script></body>');
    });
    s.listen(port, '127.0.0.1', () => resolve(s));
  });
  t.after(() => srv.close());
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'see-'));
  const r = await see([`http://127.0.0.1:${port}/`, 'phone', '--viewport', '390x844', '--viewport', '320x568', '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr, /NOT a real phone layout/, 'no fallback to the cut-off window render');
  for (const [w, h] of [[390, 844], [320, 568]]) {
    const f = fs.readdirSync(out).find(n => n.endsWith(`-phone-${w}x${h}.png`));
    assert.ok(f, `shot for ${w}x${h}`);
    const png = fs.readFileSync(path.join(out, f));
    assert.equal(png.toString('latin1', 1, 4), 'PNG');
    assert.deepEqual([png.readUInt32BE(16), png.readUInt32BE(20)], [w, h], 'PNG is the requested pixel size');
  }
  assert.deepEqual(seen.sort(), ['320x568', '390x844'], 'the page itself laid out at the requested size');
});

test('sandboxed lane: requests are served by the see-broker with identical output', async t => {
  // No real Chrome anywhere in this test: a fake chrome script writes a
  // stub PNG, proving the spool protocol end-to-end deterministically.
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'see-ws-'));
  fs.mkdirSync(path.join(ws, '.botference'), { recursive: true });
  const fake = path.join(ws, 'fake-chrome');
  fs.writeFileSync(fake, `#!/bin/bash
for a in "$@"; do case "$a" in --screenshot=*) f="\${a#--screenshot=}";; esac; done
head -c 2048 /dev/zero > "$f"
`, { mode: 0o755 });

  // broker in the workspace, with a private ledger index
  const index = path.join(ws, 'ledger-index');
  fs.writeFileSync(index, path.join(ws, '.botference', 'services.json') + '\n');
  const broker = (await import('node:child_process')).spawn(
    BOTFERENCE, ['see', '--serve'],
    { cwd: ws, env: { ...process.env, BOTFERENCE_CHROME: fake, BOTFERENCE_SERVICE_INDEX: index } });
  t.after(() => broker.kill());
  // register the broker in the ledger so clients consider it alive
  fs.writeFileSync(path.join(ws, '.botference', 'services.json'),
    JSON.stringify({ services: [{ name: 'see-broker', pid: broker.pid }] }));
  await new Promise(r => setTimeout(r, 1200));

  // the client is "sandboxed": forced onto the broker lane, no chrome env
  const r = await see([':1', 'brokered', '--viewport', '111x222'], {
    cwd: ws,
    env: { ...process.env, BOTFERENCE_SEE_FORCE_BROKER: '1', BOTFERENCE_SERVICE_INDEX: index },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^wrote: .*-brokered-111x222\.png$/m, 'broker output relayed verbatim');
  const shots = fs.readdirSync(path.join(ws, '.botference', 'shots'));
  assert.equal(shots.length, 1);
  assert.ok(fs.statSync(path.join(ws, '.botference', 'shots', shots[0])).size >= 2048);
  // spool drained: no request or result files left behind
  assert.deepEqual(fs.readdirSync(path.join(ws, '.botference', 'see')), []);
});

test('see renders a local file via file:// — no server needed',
  { skip: CHROME ? false : 'no headless browser (set BFP_TEST_BROWSER)' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'see-file-'));
  fs.writeFileSync(path.join(dir, 'chart report.html'),
    '<body style="background:#333"><svg width="200" height="100"><rect width="200" height="100" fill="#d97757"/></svg></body>');
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'see-'));
  const r = await see(['chart report.html', '--viewport', '400x300', '--out', out], { cwd: dir });
  assert.equal(r.status, 0, r.stderr);
  const files = fs.readdirSync(out);
  assert.equal(files.length, 1);
  assert.match(files[0], /-chart-report-400x300\.png$/, 'label derived from the filename, sanitized');
  assert.ok(fs.statSync(path.join(out, files[0])).size > 1000);
});

test('sandboxed lane: file targets work from a subdirectory (absolutized into the workspace spool)', async t => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'see-ws2-'));
  fs.mkdirSync(path.join(ws, '.botference'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'charts'));
  fs.writeFileSync(path.join(ws, 'charts', 'hero.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  const fake = path.join(ws, 'fake-chrome');
  fs.writeFileSync(fake, `#!/bin/bash
for a in "$@"; do case "$a" in --screenshot=*) f="\${a#--screenshot=}";; esac; done
head -c 2048 /dev/zero > "$f"
`, { mode: 0o755 });
  const index = path.join(ws, 'ledger-index');
  fs.writeFileSync(index, path.join(ws, '.botference', 'services.json') + '\n');
  const broker = (await import('node:child_process')).spawn(
    BOTFERENCE, ['see', '--serve'],
    { cwd: ws, env: { ...process.env, BOTFERENCE_CHROME: fake, BOTFERENCE_SERVICE_INDEX: index } });
  t.after(() => broker.kill());
  fs.writeFileSync(path.join(ws, '.botference', 'services.json'),
    JSON.stringify({ services: [{ name: 'see-broker', pid: broker.pid }] }));
  await new Promise(r => setTimeout(r, 1200));

  // client sits in ws/charts and names the file relative to THERE; the
  // request must still land in ws/.botference/see and resolve the file
  const r = await see(['hero.svg', '--viewport', '300x300'], {
    cwd: path.join(ws, 'charts'),
    env: { ...process.env, BOTFERENCE_SEE_FORCE_BROKER: '1', BOTFERENCE_SERVICE_INDEX: index },
  });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, /^wrote: .*-hero-300x300\.png$/m);
  assert.deepEqual(fs.readdirSync(path.join(ws, '.botference', 'see')), [], 'spool drained');
});

test('sandboxed lane: a clear error when no broker service is alive', async () => {
  const r = await see([':1', 'x'],
    { env: { ...process.env, BOTFERENCE_SEE_FORCE_BROKER: '1', BOTFERENCE_SERVICE_INDEX: '/dev/null' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /no see-broker service is alive/);
  assert.match(r.stderr, /botference service start see-broker/);
});

test('see fails plainly on an unknown service name and a bad viewport', async () => {
  const r = await see(['no-such-service-xyz'],
    { env: { ...process.env, BOTFERENCE_SERVICE_INDEX: '/dev/null' } });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not a URL, an existing file, or a running service name/);

  const r2 = await see(['http://127.0.0.1:1/', '--viewport', 'huge']);
  assert.notEqual(r2.status, 0);
  assert.match(r2.stderr, /bad viewport/);
});
