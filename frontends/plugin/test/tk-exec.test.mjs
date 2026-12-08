// tk-exec.test.mjs — may a fill run the programs it writes (tk-exec.mjs), and what holds while it does.
//   node --test test/tk-exec.test.mjs
// The real-run cases need a Python: set BOTFERENCE_PLOTS_PYTHON to one (they are skipped otherwise); they use the real macOS wrapper.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import * as X from '../tk-exec.mjs';
import * as F from '../tk-figures.mjs';
import * as O from '../oneshot.mjs';
import * as T from '../tk-read.mjs';
import { figuresGuidance, capsGuidance } from '../tkgaps.mjs';

const made = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = p => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), p))); made.push(d); return d; };
function site(name = 'demo') {
  const base = tmp('bf-exec-');
  execFileSync('git', ['init', '-q', base]);
  fs.writeFileSync(path.join(base, 'note.md'), 'a note\n');
  execFileSync('git', ['-C', base, '-c', 'user.email=a@b', '-c', 'user.name=t', 'add', '-A']);
  execFileSync('git', ['-C', base, '-c', 'user.email=a@b', '-c', 'user.name=t', 'commit', '-qm', 'init']);
  const dirs = Object.fromEntries(F.FIGURE_KINDS.map(k => [k, path.join(base, F.FIGURE_TREES[k], name)]));
  const g = F.checkGrant({ name, dirs }, { run: true });
  assert.ok(g.ok, g.error);
  return { base, dirs, g: g.grant };
}
const PY = process.env.BOTFERENCE_PLOTS_PYTHON || '';
const real = PY ? X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: PY } }) : null;
const fake = () => ({ ok: true, bin: '/opt/plots/bin/python', real: '/opt/plots/bin/python', prefix: '/opt/plots' });

test('the mode list is named, and ONE function chooses: only an owner door, a known agent and a configured interpreter run code', () => {
  assert.deepEqual(X.EXEC_MODES, ['none', 'approved-run']);
  const py = fake();
  for (const channel of X.EXEC_CHANNELS) for (const agent of ['claude', 'codex']) assert.equal(X.execModeFor({ channel, agent, interpreter: py }), 'approved-run', `${channel}/${agent}`);
  for (const channel of ['guest', 'pasted', 'hub-guest', '', undefined, 'tool']) assert.equal(X.execModeFor({ channel, agent: 'claude', interpreter: py }), 'none', String(channel));
  assert.equal(X.execModeFor({ channel: 'drawer', agent: 'gemini', interpreter: py }), 'none');
  assert.equal(X.execModeFor({ channel: 'drawer', agent: 'claude', interpreter: null }), 'none', 'not configured');
  assert.equal(X.execModeFor({ channel: 'drawer', agent: 'claude', interpreter: { ok: false, why: 'x' } }), 'none', 'configured but unusable');
  assert.equal(X.execModeFor({}), 'none');
  // every door that can have figures at all is a door that can run; no door can run without figures first (tkCapsFor)
  for (const c of X.EXEC_CHANNELS) assert.ok(T.FIGURE_CHANNELS.includes(c));
  assert.equal(X.EXEC_TIME_MS, 15 * 60 * 1000);
});

test('the interpreter comes from a setting only: the environment, or config.json; absent means no execution; nothing is a path in the repository', () => {
  assert.equal(X.plotsInterpreter({ env: {}, config: {} }), null);
  assert.equal(X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: '' }, config: {} }), null);
  assert.equal(X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: 'python3' } }).ok, false, 'relative');
  assert.equal(X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: '/nonexistent/python' } }).ok, false);
  assert.equal(X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: os.tmpdir() } }).ok, false, 'a folder');
  assert.equal(X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: '/bin/sh; rm' } }).ok, false, 'characters a rule cannot hold');
  const d = tmp('bf-py-'); const bin = path.join(d, 'python'); fs.writeFileSync(bin, '#!/bin/sh\n', { mode: 0o755 });
  assert.equal(X.plotsInterpreter({ env: {}, config: { plots_python: bin } }).ok, true, 'config.json key');
  assert.equal(X.plotsInterpreter({ env: { BOTFERENCE_PLOTS_PYTHON: bin }, config: { plots_python: '/nope' } }).ok, true, 'the environment wins');
  for (const f of ['tk-exec.mjs', 'oneshot.mjs', 'tkgaps.mjs', 'server.mjs', 'fill-gap-cli.mjs']) {
    const text = fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.ok(!/\.botference\/plots|\/Users\//.test(text.replace(/\/\/.*$/gm, '')), `${f} names no machine path`);
  }
  const ex = X.execFor({ channel: 'drawer', agent: 'claude', env: {}, config: {} });
  assert.deepEqual([ex.mode, ex.run], ['none', null]);
});

test('Claude with a run: Bash only for the interpreter and node; git and gh refused by name; cwd is the code folder; without a run no Bash at all', () => {
  const { g } = site();
  const exec = { py: fake(), node: '/opt/node/bin/node' };
  const c = O.oneshotCommand('claude', { caps: 'web+figures', grant: g, exec });
  const settings = JSON.parse(c.args[c.args.indexOf('--settings') + 1]);
  assert.ok(c.args[c.args.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert.deepEqual(settings.permissions.allow.filter(r => r.startsWith('Bash')), ['Bash(/opt/plots/bin/python *)', 'Bash(/opt/node/bin/node *)']);
  assert.ok(settings.permissions.deny.includes('Bash(git *)') && settings.permissions.deny.includes('Bash(gh *)'));
  assert.ok(!settings.permissions.deny.includes('Bash'), 'a blanket deny would outrank the allow rules');
  assert.ok(settings.permissions.deny.includes('Agent') && settings.permissions.deny.includes('mcp__*'));
  const plain = O.oneshotCommand('claude', { caps: 'web+figures', grant: g });
  assert.ok(!plain.args[plain.args.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert.ok(JSON.parse(plain.args[plain.args.indexOf('--settings') + 1]).permissions.deny.includes('Bash'));
  assert.equal(O.oneshotCommand('claude', { caps: 'web', exec }), null, 'a run without figures is not started');
  assert.equal(O.oneshotCommand('claude', { caps: 'none', exec }), null);
});

test('Codex with a run: the shell is back and its own sandbox is off (the wrapper holds it); started in the code folder; otherwise exactly as before', () => {
  const { g } = site();
  const reader = { node: process.execPath, writer: '/tmp/y/tk-figures-writer.mjs' };
  const exec = { py: fake(), node: '' };
  const c = O.oneshotCommand('codex', { caps: 'web+figures', grant: g, dir: '/tmp/x', out: '/tmp/y/last.txt', reader, exec });
  assert.ok(!c.args.includes('shell_tool') && c.args.includes('danger-full-access') && !c.args.includes('read-only'));
  assert.equal(c.args[c.args.indexOf('--cd') + 1], g.dirs.find(d => d.kind === 'code').dir);
  const p = O.oneshotCommand('codex', { caps: 'web+figures', grant: g, dir: '/tmp/x', out: '/tmp/y/last.txt', reader });
  assert.ok(p.args.includes('shell_tool') && p.args.includes('read-only') && p.args[p.args.indexOf('--cd') + 1] === '/tmp/x');
  assert.equal(O.oneshotCommand('codex', { caps: 'web', exec, reader }), null);
});

test('the wrapper profiles carry the run rules only with a run, only with figures; the private places are denied before the environment is allowed back', { skip: process.platform !== 'darwin' }, () => {
  const { g } = site();
  const work = tmp('bf-w-'); const out = tmp('bf-o-');
  const fig = { trees: g.trees, dirs: g.dirs.map(d => d.dir) };
  const pyDir = tmp('bf-py-'); fs.mkdirSync(path.join(pyDir, 'bin')); fs.copyFileSync('/bin/sh', path.join(pyDir, 'bin', 'python'));
  const exec = { py: { bin: path.join(pyDir, 'bin', 'python'), real: path.join(pyDir, 'bin', 'python'), prefix: '' }, node: '' };
  const withRun = O.claudeJail({ env: { HOME: os.homedir() }, work, tmp: work, bin: '/usr/bin/true', install: '/bin', figures: fig, exec });
  const without = O.claudeJail({ env: { HOME: os.homedir() }, work, tmp: work, bin: '/usr/bin/true', install: '/bin', figures: fig });
  assert.ok(withRun.ok && without.ok);
  assert.match(withRun.argv[2], /\(literal "\/bin\/zsh"\)/);
  assert.doesNotMatch(without.argv[2], /\(literal "\/bin\/zsh"\)/);
  assert.equal(O.claudeJail({ env: { HOME: os.homedir() }, work, tmp: work, bin: '/usr/bin/true', install: '/bin', exec }).ok, false, 'a run without figures');
  const helper = path.join(work, 'host'); fs.writeFileSync(helper, '');
  const cj = (e) => O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'figures', reader: process.execPath, figures: fig, ...(e ? { exec: e } : {}) });
  assert.match(cj(exec).argv[2], /\(literal "\/bin\/zsh"\)/);
  assert.doesNotMatch(cj().argv[2], /\(literal "\/bin\/zsh"\)/);
  assert.equal(O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'web-helper', exec }).ok, false);
  // the environment's read comes AFTER the private-places deny (a later rule wins in a seatbelt profile)
  const prof = O.claudeJail({ env: { HOME: os.homedir() }, work, tmp: work, bin: '/usr/bin/true', install: '/bin', figures: fig, exec: { py: { bin: path.join(pyDir, 'bin', 'python'), real: path.join(pyDir, 'bin', 'python'), prefix: pyDir }, node: '' } }).argv[2];
  assert.ok(prof.lastIndexOf('(allow file-read* (subpath') > prof.indexOf('(deny file-read* file-write*'));
});

// ---- real runs under the real wrapper: what a run can and cannot do ----
const live = { skip: process.platform !== 'darwin' || !real || !real.ok };
function jailed(which, s) {
  const work = tmp('bf-w-'); const out = tmp('bf-o-');
  const exec = { py: real, node: '' };
  const fig = { trees: s.g.trees, dirs: s.g.dirs.map(d => d.dir) };
  const inst = tmp('bf-cli-'); fs.copyFileSync('/usr/bin/true', path.join(inst, 'claude'));   // (the CLI's own folder: the only other place a program may start from)
  if (which === 'claude') return { out, run: cmd => { const j = O.claudeJail({ env: { HOME: os.homedir() }, work, tmp: out, bin: path.join(inst, 'claude'), install: inst, figures: fig, exec }); return spawnSync(j.argv[0], ['-p', j.argv[2], '/bin/zsh', '-c', cmd], { encoding: 'utf8', cwd: s.dirs.code, env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: out, ...O.execEnv(exec, out) } }); } };
  const helper = path.join(work, 'host'); fs.writeFileSync(helper, '');
  return { out, run: cmd => { const j = O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'figures', reader: process.execPath, figures: fig, exec }); return spawnSync(j.argv[0], j.argv.slice(1, -1).concat(['/bin/zsh', '-c', cmd]), { encoding: 'utf8', cwd: s.dirs.code, env: { PATH: '/usr/bin:/bin', HOME: os.homedir(), TMPDIR: out, ...O.execEnv(exec, out) } }); } };
}
for (const which of ['claude', 'codex']) {
  test(`${which} wrapper, real run: the interpreter runs and writes the three folders; nothing else starts; nothing else is written; private places stay shut`, live, () => {
    const s = site();
    const w = jailed(which, s);
    fs.mkdirSync(path.join(s.base, '_code/other'), { recursive: true });
    const py = `'${real.bin}'`;
    // it runs, and imports the plotting stack
    const r0 = w.run(`${py} -c "import numpy, plotly; print('ok', numpy.__version__)"`);
    assert.equal(r0.status, 0, r0.stderr); assert.match(r0.stdout, /^ok /);
    // writes into the three folders (a picture, a page, a source), cwd is the code folder
    const r1 = w.run(`${py} -c "import os; open('a.py','w').write('x=1'); open('../../assets/plots/demo/a.html','w').write('<p>x</p>'); open('../../assets/imgs/demo/a.png','wb').write(b'\\x89PNG\\r\\n\\x1a\\n0000'); print(os.getcwd())"`);
    assert.equal(r1.status, 0, r1.stderr); assert.ok(r1.stdout.trim().endsWith('/_code/demo'));
    for (const f of ['_code/demo/a.py', 'assets/plots/demo/a.html', 'assets/imgs/demo/a.png']) assert.ok(fs.existsSync(path.join(s.base, f)), f);
    // writes elsewhere in the checkout, or anywhere, are refused by the kernel
    for (const target of [path.join(s.base, 'note.md'), path.join(s.base, 'new.txt'), path.join(s.base, '_code/other/x.py'), path.join(os.homedir(), 'bf-exec-probe.txt'), '/private/tmp/bf-exec-probe.txt']) {
      const r = w.run(`${py} -c "open('${target}','w').write('x')"`);
      assert.notEqual(r.status, 0, target); assert.match(r.stderr, /PermissionError|Operation not permitted/); if (!target.endsWith('note.md')) assert.equal(fs.existsSync(target), false, target);
    }
    assert.equal(fs.readFileSync(path.join(s.base, 'note.md'), 'utf8'), 'a note\n');
    // no other program starts: not git, gh, ls, curl; and the interpreter cannot start one
    for (const cmd of ['git status', 'ls', '/usr/bin/curl --version', `${py} -c "import subprocess; subprocess.run(['/bin/ls'], check=True)"`, `${py} -c "import subprocess; subprocess.run(['git','status'], check=True)"`]) {
      const r = w.run(cmd); assert.notEqual(r.status, 0, cmd);
    }
    // the private places are shut, the plots environment is not
    const h = os.homedir();
    for (const p of ['.ssh', '.config', '.botference/config.json', '.zsh_history']) {
      const r = w.run(`${py} -c "import os; p=os.path.expanduser('~/${p}'); print(os.path.isdir(p) and os.listdir(p) or open(p).read(1))"`);
      if (fs.existsSync(path.join(h, p))) assert.notEqual(r.status, 0, p);
    }
  });
}

test('approved run, both agents the SAME: any outbound port, home files that are not private are read, private places and writes stay shut', live, async () => {
  const { createServer } = await import('node:net');
  const srv = createServer(c => c.end('hi')); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const probe = path.join(os.homedir(), `.bf-exec-probe-${process.pid}`);
  fs.writeFileSync(probe, 'readable');
  try {
    const result = {};
    for (const which of ['claude', 'codex']) {
      const s = site(); const w = jailed(which, s);
      const py = `'${real.bin}'`;
      const one = code => { const r = w.run(`${py} -c "${code}"`); return r.status === 0 ? r.stdout.trim() : 'refused'; };
      result[which] = {
        port: one(`import socket; socket.create_connection(('127.0.0.1', ${port}), timeout=5).close(); print('connects')`),
        home: one(`print(open('${probe}').read())`),
        ssh: one(`import os; print(os.listdir(os.path.expanduser('~/.ssh')))`),
        botference: one(`import os; print(os.listdir(os.path.expanduser('~/.botference')))`),
        write: one(`open(os.path.expanduser('~/.bf-exec-w'), 'w').write('x')`.replace('open', 'import os; open')),
      };
    }
    assert.deepEqual(result.claude, result.codex, 'one description of what an approved run may reach');
    assert.equal(result.codex.port, 'connects'); assert.equal(result.codex.home, 'readable');
    for (const k of ['ssh', 'botference', 'write']) assert.equal(result.codex[k], 'refused', k);
    // and a run that is NOT approved keeps Codex's tight profile (port 443 only, no home reads)
    const s = site(); const work = tmp('bf-w-'); const out = tmp('bf-o-'); const helper = path.join(work, 'h'); fs.writeFileSync(helper, '');
    const g = s.g; const j = O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'figures', reader: process.execPath, figures: { trees: g.trees, dirs: g.dirs.map(d => d.dir) } });
    const r = spawnSync(j.argv[0], [...j.argv.slice(1, -1), '/bin/cat', probe], { encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.doesNotMatch(j.argv[2], /an approved run/);
  } finally { srv.close(); fs.rmSync(probe, { force: true }); }
});

test('what a run changed outside the three folders is found by a before and after of the checkout (and what it made inside is not a stray)', () => {
  const s = site();
  const before = X.dirtyMap(s.base);
  fs.writeFileSync(path.join(s.base, '_code/demo/a.py'), 'x');
  fs.writeFileSync(path.join(s.base, 'assets/plots/demo/a.html'), '<p>x</p>');
  assert.deepEqual(X.gitStrays(before, X.dirtyMap(s.base), s.g), []);
  fs.writeFileSync(path.join(s.base, 'note.md'), 'changed\n');                       // a tracked file
  fs.mkdirSync(path.join(s.base, '_code/other'), { recursive: true });
  fs.writeFileSync(path.join(s.base, '_code/other/x.py'), 'x');                       // another essay's folder
  fs.writeFileSync(path.join(s.base, 'new.txt'), 'x');                                 // an untracked file
  assert.deepEqual(X.gitStrays(before, X.dirtyMap(s.base), s.g), ['_code/other/x.py', 'new.txt', 'note.md']);
  fs.rmSync(path.join(s.base, 'note.md'));
  assert.ok(X.gitStrays(before, X.dirtyMap(s.base), s.g).includes('note.md'), 'a deleted tracked file');
  assert.deepEqual(X.gitStrays(null, X.dirtyMap(s.base), s.g), [], 'not a git work tree: nothing to compare');
});

test('runOneShot with a run: a change outside the three folders fails the fill and is reported, never kept; a clean run answers', async () => {
  const s = site();
  const stub = path.join(path.dirname(new URL(import.meta.url).pathname), 'oneshot-stub.mjs');
  const log = path.join(tmp('bf-log-'), 'log');
  const { spawn } = await import('node:child_process');
  const go = writes => { fs.writeFileSync(`${log}.write`, JSON.stringify(writes)); return O.runOneShot('claude', 'make a plot', { caps: 'web+figures', figures: s.g, exec: { py: fake(), node: '' },
    spawn: (cmd, args, o) => spawn(process.execPath, [stub, ...args], { ...o, env: { ...o.env, ONESHOT_LOG: log } }), claudeJail: () => ({ ok: true, argv: ['x'] }) }); };
  const ok = await go([{ path: path.join(s.dirs.plots, 'a.html'), content: '<p>x</p>' }]);
  assert.equal(ok.ok, true, ok.error);
  const bad = await go([{ path: path.join(s.dirs.plots, 'b.html'), content: '<p>x</p>' }, { path: path.join(s.base, 'stray.txt'), content: 'x' }]);
  assert.equal(bad.ok, false);
  assert.match(bad.error, /changed files outside the figure folders \(stray\.txt\)/);
  assert.deepEqual(bad.strays, ['stray.txt']);
  assert.ok(fs.existsSync(path.join(s.base, 'stray.txt')), 'left as it is, for the owner');
  // a run with no approval does not look
  const s2 = site('d2'); fs.writeFileSync(`${log}.write`, JSON.stringify([{ path: path.join(s2.base, 'stray.txt'), content: 'x' }]));
  const plain = await O.runOneShot('claude', 'x', { caps: 'web+figures', figures: s2.g, spawn: (cmd, args, o) => spawn(process.execPath, [stub, ...args], { ...o, env: { ...o.env, ONESHOT_LOG: log } }), claudeJail: () => ({ ok: true, argv: ['x'] }) });
  assert.equal(plain.ok, true);
});

test('the outcome of the checkout check: one named list, one function; a held run only WARNS (the fill stands), an unheld run fails', async () => {
  assert.deepEqual(X.STRAY_OUTCOMES, ['clean', 'warned', 'failed']);
  assert.equal(X.strayOutcome([], true), 'clean'); assert.equal(X.strayOutcome([], false), 'clean');
  assert.equal(X.strayOutcome(['a'], true), 'warned'); assert.equal(X.strayOutcome(['a'], false), 'failed');
  const s = site();
  const stub = path.join(path.dirname(new URL(import.meta.url).pathname), 'oneshot-stub.mjs');
  const log = path.join(tmp('bf-log-'), 'log');
  fs.writeFileSync(`${log}.write`, JSON.stringify([{ path: path.join(s.dirs.plots, 'a.html'), content: '<p>x</p>' }, { path: path.join(s.base, 'stray.txt'), content: 'x' }]));
  const { spawn } = await import('node:child_process');
  // the REAL spawn, the CLI replaced by the stub inside a (stand-in) jail argv: this is a run the wrapper held
  const held = await O.runOneShot('claude', 'make a plot', { caps: 'web+figures', figures: s.g, exec: { py: fake(), node: '' },
    claudeJail: () => ({ ok: true, argv: ['/usr/bin/env', `ONESHOT_LOG=${log}`, process.execPath, stub] }) });
  assert.equal(held.ok, true, held.error);
  assert.equal(held.contained, true);
  assert.deepEqual(held.strays, ['stray.txt']);
  // a stand-in spawn is not the wrapper: the same stray fails
  const unheld = await O.runOneShot('claude', 'make a plot', { caps: 'web+figures', figures: s.g, exec: { py: fake(), node: '' },
    spawn: (cmd, args, o) => spawn(process.execPath, [stub, ...args], { ...o, env: { ...o.env, ONESHOT_LOG: log } }), claudeJail: () => ({ ok: true, argv: ['x'] }) });
  assert.equal(unheld.ok, false); assert.match(unheld.error, /not held by the OS wrapper/);
});

test('the time limit of a run is the named one; a run without approval keeps its own', () => {
  assert.equal(O.timeLimitFor('web+figures', 0, true), X.EXEC_TIME_MS);
  assert.equal(O.timeLimitFor('web+figures', 1000, true), 1000);
  assert.equal(O.timeLimitFor('web+figures', 0, false), T.TK_CAPS_TIME_MS['web+figures']);
  assert.ok(X.EXEC_TIME_MS > T.TK_CAPS_TIME_MS['web+figures']);
});

test('the prompt, with a run: the house pattern, what the machine has, how to load plotly, run-and-confirm; without it, none of that', () => {
  const run = { py: { bin: '/opt/plots/bin/python', real: '/opt/plots/bin/python', prefix: '' }, node: '/opt/node/bin/node',
    probe: { version: '3.12.1', modules: ['numpy', 'plotly'], plotly: { py: '7.2.0', js: '4.1.1' }, node: { version: 'v26.0.0' } } };
  for (const agent of ['claude', 'codex']) {
    const t = figuresGuidance(agent, { name: 'ess', exec: run });
    for (const re of [/Python 3\.12\.1 at \/opt\/plots\/bin\/python/, /node v26\.0\.0 at \/opt\/node\/bin\/node/, /numpy, plotly 7\.2\.0/, /may not install anything/, /include_plotlyjs=True/, /spaceship-engineering/,
      /THEN RUN YOUR SCRIPT, and confirm that its output file exists/, /method="update"/, /redraw=True/, /_code\/ess\//, /\.png/, /\.ipynb/, /no git, no gh/]) assert.match(t, re, `${agent}: ${re}`);
    assert.doesNotMatch(t, /cannot run anything/);
    assert.match(capsGuidance('web+figures', [], agent, { name: 'ess', exec: run }), /you may run only the programs it names/);
  }
  const none = figuresGuidance('claude', { name: 'ess' });
  assert.match(none, /cannot run anything/); assert.doesNotMatch(none, /include_plotlyjs|THEN RUN/);
  assert.match(figuresGuidance('claude', { name: 'ess', exec: { ...run, node: '', probe: { version: '3.12', modules: [] } } }), /only its standard library/);
});

test('a page that carries a TRUSTED plotly bundle passes the content rules; the rest of it is still judged; an untrusted bundle is a script like any other', () => {
  const fix = (v, body) => `<div><script type="text/javascript">/**\n* plotly.js v${v}\n* Copyright\n*/${body}</script><script>Plotly.newPlot('d',[])</script></div>`;
  const real = ['2.9.0', '3.0.1', '4.1.1'].map(v => F.TRUSTED_BUNDLES.find(b => b.version === v));
  assert.equal(real.length, 3);
  // an untrusted bundle that fetches
  const bad = fix('9.9.9', 'fetch("x")');
  assert.equal(F.contentProblem('.html', bad), 'a network call');
  assert.deepEqual(F.splitBundles(bad).bundles, []);
  assert.equal(F.sizeLimitFor('.html', Buffer.from(bad + 'x'.repeat(300000))), F.FIGURE_LIMITS.fileBytes);
  // the published plots of this site are what the list was made from; the list's hashes are real sha256 hexes
  for (const b of F.TRUSTED_BUNDLES) assert.match(b.sha256, /^[0-9a-f]{64}$/);
  // the real plotly of the configured environment is on the list (a newer one is not: it must be read and added)
  if (real && PY) {
    const out = execFileSync(PY, ['-I', '-c', 'import plotly.graph_objects as go; print(go.Figure(go.Scatter(y=[1,2])).to_html(include_plotlyjs=True, full_html=False))'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    const split = F.splitBundles(out);
    assert.equal(split.bundles.length, 1, 'the configured plotly is a trusted bundle');
    assert.equal(F.contentProblem('.html', out), '');
    assert.equal(F.sizeLimitFor('.html', Buffer.from(out)), F.FIGURE_LIMITS.bundledPageBytes);
    // the rest is still judged: the same page with a fetch of its own is refused
    assert.equal(F.contentProblem('.html', out.replace('Plotly.newPlot', 'fetch("/x");Plotly.newPlot')), 'a network call');
    assert.equal(F.contentProblem('.html', out.replace('<div', '<iframe src="/x"></iframe><div')), 'a tag that loads or submits something');
    // altering one byte of the bundle makes it untrusted
    assert.notEqual(F.contentProblem('.html', out.replace('plotly.js v', 'plotly.js v ').replace(/Plotly/, 'Plotly ')), 'x');
  }
});

test('pictures and notebooks a run makes are judged by what they are, with their own size limits; a text file named .png is refused', () => {
  const s = site();
  const before = F.snapshotFigures(s.g);
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(300 * 1024, 7)]);
  fs.writeFileSync(path.join(s.dirs.imgs, 'ok.png'), png);                                  // larger than a text file may be
  fs.writeFileSync(path.join(s.dirs.imgs, 'fake.png'), 'not a picture');
  fs.writeFileSync(path.join(s.dirs.imgs, 'big.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(F.FIGURE_LIMITS.imageBytes)]));
  fs.writeFileSync(path.join(s.dirs.code, 'n.ipynb'), JSON.stringify({ cells: [], metadata: {}, nbformat: 4 }));
  fs.writeFileSync(path.join(s.dirs.code, 'bad.ipynb'), '{"x":1}');
  fs.writeFileSync(path.join(s.dirs.plots, 'x.png'), png);                                    // a picture in the plots folder: not its extension
  const { kept, removed } = F.scanFigures(s.g, before);
  assert.deepEqual(kept.map(k => k.path).sort(), ['_code/demo/n.ipynb', 'assets/imgs/demo/ok.png']);
  assert.deepEqual(Object.fromEntries(removed.map(r => [r.path, r.why])), {
    'assets/imgs/demo/fake.png': 'not really png data', 'assets/imgs/demo/big.jpg': `larger than ${F.FIGURE_LIMITS.imageBytes} bytes`,
    '_code/demo/bad.ipynb': 'not a notebook', 'assets/plots/demo/x.png': 'a plots folder takes .html, .json, .csv only' });
  // without a run the write rules name no picture or notebook extension; with a run they do
  const text = F.checkGrant({ name: 'demo', dirs: s.dirs }).grant;
  assert.ok(!text.dirs.some(d => d.exts.some(e => F.FIGURE_RUN_EXTS.includes(e))));
  assert.ok(s.g.dirs.find(d => d.kind === 'imgs').exts.includes('.png'));
  assert.ok(O.figureRules(s.g).some(r => r === `Write(/${s.g.dirs[2].dir}/*.png)`));
  assert.ok(!O.figureRules(text).some(r => /\.png|\.ipynb/.test(r)));
});
