// tk-figures.test.mjs — what a draft's agent may write (tk-figures.mjs, tk-figures-writer.mjs, the Claude rules and the Codex run).
//   node --test test/tk-figures.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as F from '../tk-figures.mjs';
import * as W from '../tk-figures-writer.mjs';
import * as O from '../oneshot.mjs';
import * as T from '../tk-read.mjs';
import { figuresGuidance, draftPrompt, gapPrompt, gapMove, askForGap } from '../tkgaps.mjs';
import { blygKeyLines } from '../blyg-note.mjs';

const made = [];
process.on('exit', () => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
function blog(name = 'demo') {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bf-figs-')));
  made.push(base);
  const dirs = Object.fromEntries(F.FIGURE_KINDS.map(k => [k, path.join(base, F.FIGURE_TREES[k], name)]));
  return { base, dirs, name };
}
const grantOf = b => { const g = F.checkGrant({ name: b.name, dirs: b.dirs }); assert.ok(g.ok, g.error); return g.grant; };

test('the constants: three kinds, their trees and extensions; nothing executable in the served roots but the page', () => {
  assert.deepEqual(F.FIGURE_KINDS, ['code', 'plots', 'imgs']);
  assert.deepEqual(F.FIGURE_TREES, { code: '_code', plots: 'assets/plots', imgs: 'assets/imgs' });
  assert.deepEqual(F.FIGURE_EXTS.plots, ['.html', '.json', '.csv']);
  assert.deepEqual(F.FIGURE_EXTS.imgs, ['.svg', '.png', '.jpg', '.webp']);
  assert.deepEqual(F.FIGURE_RUN_EXTS, ['.png', '.jpg', '.webp', '.ipynb'], 'what only a run makes');
  assert.ok(F.FIGURE_LIMITS.fileBytes > 0 && F.FIGURE_LIMITS.files > 0);
});

test('checkGrant: makes the three folders; refuses a wrong shape, a mismatched name, .., a link tree', () => {
  const b = blog();
  const g = grantOf(b);
  assert.equal(g.dirs.length, 3);
  for (const d of Object.values(b.dirs)) assert.ok(fs.statSync(d).isDirectory());
  assert.equal(F.checkGrant({ name: 'demo', dirs: { ...b.dirs, plots: b.dirs.plots + '2' } }).ok, false);
  assert.equal(F.checkGrant({ name: '../x', dirs: b.dirs }).ok, false);
  assert.equal(F.checkGrant({ name: 'demo', dirs: { ...b.dirs, code: `${b.base}/a/../_code/demo` } }).ok, false);
  assert.equal(F.checkGrant({ name: 'demo', dirs: { ...b.dirs, imgs: 'relative/assets/imgs/demo' } }).ok, false);
  const other = blog();
  assert.equal(F.checkGrant({ name: 'demo', dirs: { ...b.dirs, imgs: other.dirs.imgs } }).ok, false, 'one checkout');
  // a tree that is a link elsewhere
  const c = blog('z');
  fs.rmSync(path.join(c.base, 'assets/plots'), { recursive: true, force: true });
  const away = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-away-')); made.push(away);
  fs.mkdirSync(path.join(c.base, 'assets'), { recursive: true });
  fs.symlinkSync(away, path.join(c.base, 'assets/plots'));
  assert.equal(F.checkGrant({ name: 'z', dirs: c.dirs }).ok, false);
});

test('scanFigures keeps what is within the limits and takes back the rest', () => {
  const b = blog();
  const g = grantOf(b);
  const before = F.snapshotFigures(g);
  fs.writeFileSync(path.join(b.dirs.plots, 'ok.html'), '<html><script>const x=1</script></html>');
  fs.writeFileSync(path.join(b.dirs.code, 'ok.py'), 'print(1)\n');
  fs.writeFileSync(path.join(b.dirs.plots, 'bad.exe'), 'x');                       // extension
  fs.writeFileSync(path.join(b.dirs.plots, 'big.html'), 'x'.repeat(F.FIGURE_LIMITS.fileBytes + 1));
  fs.writeFileSync(path.join(b.dirs.plots, 'net.html'), '<script src="https://cdn.example/x.js"></script>');
  fs.writeFileSync(path.join(b.dirs.plots, 'fetch.html'), '<script>fetch("/x")</script>');
  fs.writeFileSync(path.join(b.dirs.imgs, 'a.svg'), '<svg onload="x()"></svg>');
  fs.writeFileSync(path.join(b.dirs.imgs, 'b.svg'), '<svg xmlns="http://www.w3.org/2000/svg"><circle r="3"/></svg>');
  fs.mkdirSync(path.join(b.dirs.code, 'sub'));
  fs.symlinkSync('/etc/hosts', path.join(b.dirs.code, 'link.py'));
  const r = F.scanFigures(g, before);
  assert.deepEqual(r.kept.map(k => k.path).sort(), ['_code/demo/ok.py', 'assets/imgs/demo/b.svg', 'assets/plots/demo/ok.html']);
  assert.ok(r.kept.every(k => k.change === 'created'));
  const gone = r.removed.map(x => x.path).sort();
  assert.deepEqual(gone, ['_code/demo/link.py', '_code/demo/sub', 'assets/imgs/demo/a.svg', 'assets/plots/demo/big.html', 'assets/plots/demo/bad.exe', 'assets/plots/demo/fetch.html', 'assets/plots/demo/net.html'].sort());
  assert.equal(fs.existsSync(path.join(b.dirs.plots, 'bad.exe')), false);
  assert.equal(fs.existsSync(path.join(b.dirs.code, 'link.py')), false);
});

test('scanFigures: too many files; a damaged old file is restored; a deleted one comes back', () => {
  const b = blog();
  const g = grantOf(b);
  fs.writeFileSync(path.join(b.dirs.plots, 'old.html'), '<p>old</p>');
  fs.writeFileSync(path.join(b.dirs.plots, 'gone.html'), '<p>gone</p>');
  const before = F.snapshotFigures(g);
  fs.writeFileSync(path.join(b.dirs.plots, 'old.html'), '<script>fetch("/")</script>');
  fs.rmSync(path.join(b.dirs.plots, 'gone.html'));
  for (let i = 0; i < F.FIGURE_LIMITS.files + 2; i++) fs.writeFileSync(path.join(b.dirs.code, `f${String(i).padStart(2, '0')}.py`), 'x');
  const r = F.scanFigures(g, before);
  assert.equal(fs.readFileSync(path.join(b.dirs.plots, 'old.html'), 'utf8'), '<p>old</p>');
  assert.equal(fs.readFileSync(path.join(b.dirs.plots, 'gone.html'), 'utf8'), '<p>gone</p>');
  assert.equal(r.kept.length, F.FIGURE_LIMITS.files);
  assert.ok(r.removed.filter(x => /more than/.test(x.why)).length >= 2);
});

test('a plot that changes an existing file is "changed"', () => {
  const b = blog();
  const g = grantOf(b);
  fs.writeFileSync(path.join(b.dirs.plots, 'p.html'), '<p>1</p>');
  const before = F.snapshotFigures(g);
  fs.writeFileSync(path.join(b.dirs.plots, 'p.html'), '<p>2</p>');
  assert.deepEqual(F.scanFigures(g, before).kept.map(k => k.change), ['changed']);
});

test('the writer tool (Codex): writes inside its folders only, flat, by extension, size, count, content, no links', () => {
  const b = blog();
  const g = grantOf(b);
  const w = W.makeWriter({ dirs: g.dirs, trees: g.trees });
  assert.equal(w.write_figure({ path: 'plots/a.html', content: '<p>hi</p>' }).ok, true);
  assert.equal(fs.readFileSync(path.join(b.dirs.plots, 'a.html'), 'utf8'), '<p>hi</p>');
  assert.equal(w.write_figure({ path: path.join(b.dirs.code, 'a.py'), content: 'x=1' }).ok, true);
  for (const bad of ['../a.html', 'plots/../../x.html', '/etc/passwd', 'plots/sub/a.html', 'plots/a.py', 'imgs/a.html', 'other/a.html', `${b.base}/a.html`, 'plots/.hidden.html', 'plots/a b.html']) {
    assert.equal(w.write_figure({ path: bad, content: 'x' }).ok, false, bad);
  }
  assert.equal(w.write_figure({ path: 'plots/big.html', content: 'x'.repeat(F.FIGURE_LIMITS.fileBytes + 1) }).ok, false);
  assert.equal(w.write_figure({ path: 'plots/n.html', content: '<script>fetch("x")</script>' }).ok, false);
  fs.symlinkSync('/etc/hosts', path.join(b.dirs.plots, 'l.html'));
  assert.equal(w.write_figure({ path: 'plots/l.html', content: 'x' }).ok, false, 'a link is not written through');
  for (let i = 0; i < F.FIGURE_LIMITS.files; i++) w.write_figure({ path: `code/f${i}.py`, content: 'x' });
  assert.equal(w.write_figure({ path: 'code/one-more.py', content: 'x' }).ok, false);
  assert.equal(w.write_figure({ path: 'plots/a.html', content: '<p>again</p>' }).ok, true, 'a file already written may be written again');
  // reads: only under the trees
  assert.equal(w.read_figure({ path: path.join(b.dirs.plots, 'a.html') }).ok, true);
  assert.equal(w.read_figure({ path: '/etc/hosts' }).ok, false);
  assert.equal(w.list_figures({ folder: '/etc' }).ok, false);
});

test('the writer server speaks MCP and offers exactly its three tools', () => {
  const b = blog();
  const g = grantOf(b);
  const msgs = [{ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'write_figure', arguments: { path: 'plots/s.html', content: '<p>x</p>' } } },
    { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'exec', arguments: {} } }];
  const r = spawnSync(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'tk-figures-writer.mjs'), JSON.stringify({ dirs: g.dirs, trees: g.trees })],
    { input: msgs.map(m => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8' });
  const out = r.stdout.trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(out[1].result.tools.map(t => t.name), ['list_figures', 'read_figure', 'write_figure']);
  assert.equal(out[2].result.isError, false);
  assert.equal(out[3].result.isError, true);
  assert.ok(fs.existsSync(path.join(b.dirs.plots, 's.html')));
});

test('the capability list: figures are their own names, read from one function; only the named doors get them', () => {
  assert.deepEqual(T.TK_CAPS, ['none', 'web', 'web+notes', 'web+figures', 'web+notes+figures']);
  assert.deepEqual(T.capsParts('web+notes+figures'), { web: true, notes: true, figures: true });
  assert.deepEqual(T.capsParts('web'), { web: true, notes: false, figures: false });
  const read = { roots: [], hubLinkNotes: 'off' };
  assert.equal(T.tkCapsFor({ read, agent: 'claude', channel: 'api' }), 'web');
  assert.equal(T.tkCapsFor({ read, agent: 'claude', channel: 'api', figures: true }), 'web+figures');
  assert.equal(T.tkCapsFor({ read: { roots: ['/x'], hubLinkNotes: 'off' }, agent: 'codex', channel: 'api', figures: true }), 'web+notes+figures');
  assert.equal(T.tkCapsFor({ read, agent: 'claude', channel: 'hub-link', figures: true }), 'web+figures', 'the owner\'s Hub (its key holder is the owner)');
  assert.equal(T.tkCapsFor({ read, agent: 'claude', channel: 'hub-link' }), 'web', 'and only when the caller asks');
  assert.equal(T.tkCapsFor({ read, agent: 'claude', channel: 'nonsense', figures: true }), 'web');
  for (const c of T.TK_CAPS) assert.equal(O.timeLimitFor(c), T.TK_CAPS_TIME_MS[c]);
});

const G = () => { const b = blog(); return { b, g: grantOf(b) }; };
test('Claude: Write and Edit are allowed ONLY by rules naming the three folders and their extensions; Bash and the rest stay denied', () => {
  const { g } = G();
  const c = O.oneshotCommand('claude', { caps: 'web+figures', grant: g, dir: '/tmp/x', out: '/tmp/y' });
  const settings = JSON.parse(c.args[c.args.indexOf('--settings') + 1]).permissions;
  assert.equal(settings.defaultMode, 'dontAsk');
  assert.ok(!settings.allow.includes('Write') && !settings.allow.includes('Edit') && !settings.allow.includes('Bash'));
  assert.deepEqual(settings.allow.filter(a => /^(Write|Edit)\(/.test(a)).sort(), O.figureRules(g).sort());
  for (const a of O.figureRules(g)) assert.match(a, /^(Write|Edit)\(\/\/.+\/[^/]*\*\.[a-z]+\)$/);
  assert.ok(settings.deny.includes('Bash') && settings.deny.includes('NotebookEdit') && settings.deny.includes('mcp__*'));
  assert.ok(!settings.deny.includes('Write') && !settings.deny.includes('Edit'), 'a deny rule would outrank the allow rules');
  assert.equal(c.args[c.args.indexOf('--tools') + 1], 'WebSearch,WebFetch,Read,Glob,Grep,Write,Edit');
  assert.ok(c.args.includes('--restricted'));
  for (const t of g.trees) assert.ok(c.args.includes(t));
  // without figures: nothing writes, as before
  const plain = O.oneshotCommand('claude', { caps: 'web', dir: '/tmp/x', out: '/tmp/y' });
  const ps = JSON.parse(plain.args[plain.args.indexOf('--settings') + 1]).permissions;
  assert.ok(ps.deny.includes('Write') && ps.deny.includes('Edit') && !ps.allow.some(a => /^(Write|Edit)/.test(a)));
  // figures without a grant: no command at all
  assert.equal(O.oneshotCommand('claude', { caps: 'web+figures', dir: '/tmp/x', out: '/tmp/y' }), null);
});

test('Claude jail: file-write is granted to the three folders, nothing else new; reads the three trees', () => {
  const { g } = G();
  const j = O.claudeJail({ env: { HOME: os.homedir() }, work: os.tmpdir(), tmp: os.tmpdir(), bin: '/usr/bin/true', install: '/usr/bin', figures: { trees: g.trees, dirs: g.dirs.map(d => d.dir) } });
  assert.ok(j.ok);
  const profile = j.argv[2];
  for (const d of g.dirs) assert.ok(profile.includes(`(subpath "${d.dir}")`));
  const w = profile.split('\n').find(l => l.startsWith('(allow file-write*'));
  assert.ok(!w.includes(g.base + '"') && !w.includes(`(subpath "${g.base}/assets")`));
  const none = O.claudeJail({ env: { HOME: os.homedir() }, work: os.tmpdir(), tmp: os.tmpdir(), bin: '/usr/bin/true', install: '/usr/bin' });
  assert.ok(!none.argv[2].includes(g.dirs[0].dir));
});

// A REAL seatbelt test (macOS): under the jail, a process may write the grant's folders and nothing else.
test('OS evidence: under the Claude jail a write outside the three folders is refused by the kernel, one inside is not', { skip: process.platform !== 'darwin' }, () => {
  const { b, g } = G();
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-w-')); made.push(work);
  const j = O.claudeJail({ env: { HOME: os.homedir() }, work, tmp: work, bin: '/usr/bin/true', install: '/bin', figures: { trees: g.trees, dirs: g.dirs.map(d => d.dir) } });
  assert.ok(j.ok);
  const run = cmd => spawnSync(j.argv[0], ['-p', j.argv[2], '/bin/sh', '-c', cmd], { encoding: 'utf8' });
  const outside = path.join(b.base, 'assets', 'plots', 'other-essay.html');
  const inside = path.join(b.dirs.plots, 'in.html');
  const r1 = run(`echo hi > '${outside}'`);
  assert.notEqual(r1.status, 0); assert.match(r1.stderr, /Operation not permitted/);
  assert.equal(fs.existsSync(outside), false);
  const r2 = run(`echo hi > '${path.join(b.base, 'README.md')}'`);
  assert.notEqual(r2.status, 0);
  const r3 = run(`echo hi > '${inside}'`);
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(fs.existsSync(inside), true);
  // a link inside the folder pointing out: the kernel follows it and refuses
  const away = path.join(b.base, 'away.txt');
  fs.symlinkSync(away, path.join(b.dirs.plots, 'out.html'));
  const r4 = run(`echo hi > '${path.join(b.dirs.plots, 'out.html')}'`);
  assert.notEqual(r4.status, 0);
  assert.equal(fs.existsSync(away), false);
});

test('Codex: a figures run is its own named run; one this install cannot hold is refused, never run plain', () => {
  assert.deepEqual(O.CODEX_RUNS, ['plain', 'web-helper', 'notes', 'figures', 'notes+figures']);
  const ok = { version: O.CODEX_NOTES_VERSION, helper: true };
  assert.equal(O.codexRunFor({ caps: 'web+figures', ...ok }).run, 'figures');
  assert.equal(O.codexRunFor({ caps: 'web+figures', ...ok }).caps, 'web+figures');
  assert.equal(O.codexRunFor({ caps: 'web+notes+figures', roots: ['/r'], ...ok }).run, 'notes+figures');
  assert.equal(O.codexRunFor({ caps: 'web+notes+figures', roots: [], ...ok }).run, 'figures');
  assert.equal(O.codexRunFor({ caps: 'web+figures', version: '9.9.9', helper: true }).run, 'figures', 'no version is the only one allowed');
  assert.equal(O.codexRunFor({ caps: 'web+figures', ...ok, helper: false }).run, 'plain');
  assert.equal(O.codexRunFor({ caps: 'web', ...ok }).run, 'web-helper');
});

test('Codex: the command gives it the figures writer and no shell; the jail writes the three folders only', async () => {
  const { b, g } = G();
  const c = O.oneshotCommand('codex', { caps: 'web+figures', grant: g, dir: '/tmp/x', out: '/tmp/y', reader: { node: process.execPath, writer: '/tmp/y/tk-figures-writer.mjs' } });
  assert.ok(c.args.some(a => a.startsWith('mcp_servers.figures=')));
  assert.ok(!c.args.includes('mcp_servers={}'));
  assert.ok(c.args.includes('shell_tool'), 'the shell stays disabled');
  assert.ok(c.args.includes('read-only'));
  assert.equal(O.oneshotCommand('codex', { caps: 'web+figures', grant: g, dir: '/tmp/x', out: '/tmp/y' }), null, 'no writer, no run');
  const both = O.oneshotCommand('codex', { caps: 'web+notes+figures', grant: g, roots: ['/n'], dir: '/tmp/x', out: '/tmp/y', reader: { node: process.execPath, script: '/tmp/y/r.mjs', writer: '/tmp/y/w.mjs' } });
  assert.equal(both.args.filter(a => /^mcp_servers\./.test(a)).length, 2);
  if (process.platform !== 'darwin') return;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-w-')); made.push(work);
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-o-')); made.push(out);
  const helper = path.join(work, 'codex-code-mode-host'); fs.writeFileSync(helper, '');
  const j = O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'figures', reader: process.execPath,
    figures: { trees: g.trees, dirs: g.dirs.map(d => d.dir) } });
  assert.ok(j.ok, j.error);
  const text = j.argv[2];
  for (const d of g.dirs) assert.ok(text.includes(`(allow file-write* (subpath "${d.dir}")`) || text.includes(`(subpath "${d.dir}")`));
  // the profile and an `args` mismatch are refused
  assert.equal(O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'figures', reader: process.execPath }).ok, false, 'figures run without folders');
  assert.equal(O.codexJail({ env: { HOME: os.homedir() }, work, out, bin: '/usr/bin/true', helper, run: 'web-helper', figures: { trees: g.trees, dirs: [] } }).ok, false);
});

test('runOneShot refuses a figures run with no grant, and a Codex figures run on an install that cannot hold it', async () => {
  const r1 = await O.runOneShot('claude', 'x', { caps: 'web+figures' });
  assert.equal(r1.ok, false);
  const { g } = G();
  const r2 = await O.runOneShot('codex', 'x', { caps: 'web+figures', figures: g, codexBin: '/usr/bin/true', codexCliVersion: async () => '0.0.1', codexHelper: () => false });
  assert.equal(r2.ok, false);
  assert.equal(r2.error, O.CODEX_FIGURES_OFF_SAY);
});

test('asksForFigure: each word form asks for a figure and answers the word that matched; a link or text alone never does', () => {
  const yes = { 'Plot y = sin(x)': 'plot', 'two plots': 'plots', 'plotted against time': 'plotted', 'plotting both': 'plotting', 'make a FIGURE of it': 'figure', 'three figures': 'figures',
    'a chart': 'chart', 'two charts please': 'charts', 'charting it': 'charting', 'graph the data': 'graph', 'graphs': 'graphs', 'graphed': 'graphed', 'graphing': 'graphing',
    'a diagram': 'diagram', 'diagrams': 'diagrams', 'draw it': 'draw', 'draws it': 'draws', 'drawn by hand': 'drawn', 'drawing a line': 'drawing', 'sketch it': 'sketch',
    'sketches': 'sketches', 'sketched': 'sketched', 'sketching': 'sketching', 'illustrate it': 'illustrate', 'illustrates': 'illustrates', 'illustrated': 'illustrated',
    'illustrating': 'illustrating', 'an illustration': 'illustration', 'illustrations': 'illustrations', 'visualise it': 'visualise', 'visualize it': 'visualize',
    'visualises': 'visualises', 'visualized': 'visualized', 'visualising': 'visualising', 'visualization': 'visualization', 'visualisation': 'visualisation',
    'a histogram': 'histogram', 'histograms': 'histograms', 'a heatmap': 'heatmap', 'heatmaps': 'heatmaps', 'a scatter of x': 'scatter' };
  for (const [text, word] of Object.entries(yes)) assert.equal(F.asksForFigure(text), word, text);
  const no = ['link to my post on waves', 'explain the idea', 'cite the paper', 'graphene is thin', 'configure it', 'a figurehead', 'illustrateing', 'an image', 'a map of ideas', 'a table',
    'figure out why', 'we figured out why', 'figuring out the cause', 'draw on the earlier work', 'it draws on Smith', 'drawing on Smith', 'drawn on the notes', 'draw from the paper', '', null, undefined];
  for (const n of no) assert.equal(F.asksForFigure(n), '', String(n));
  assert.equal(F.asksForFigure('figure out why, then plot it'), 'plot', 'an excluded phrase does not hide a real ask');
  assert.match(F.figureRefusalSay('plot'), /^This reads as asking for a figure \(\u201cplot\u201d\), and Codex cannot make figures on this install\. Reword it, or ask Claude\.$/);
});

// What the caller (server.mjs, fill-gap-cli.mjs) does: the figures capability only when the instruction asks for a figure.
const capsFor = (instruction, agent) => T.tkCapsFor({ read: { roots: [] }, agent, channel: 'api', figures: F.asksForFigure(instruction) });
const codexRun = async (caps, { version, helper = true }) => {
  const seen = [];
  const r = await O.runOneShot('codex', 'x', { caps, ...(T.capsParts(caps).figures ? { figures: G().g } : {}), codexBin: '/usr/bin/true', codexCliVersion: async () => version, codexHelper: () => helper,
    jail: o => { seen.push(o); return { ok: false, error: 'stop here' }; } });
  return { r, seen };
};
test('Codex, an install that cannot hold figures: a passage that asks for no figure runs as a no-figures run (record says so); one that asks for a plot is refused', async () => {
  const link = capsFor('link to my post on waves', 'codex');
  assert.equal(link, 'web');
  const a = await codexRun(link, { version: '0.0.1', helper: false });
  assert.equal(a.r.error, 'stop here', 'it got as far as the jail: it was not refused');
  assert.equal(a.seen.length, 1);
  assert.equal(a.seen[0].run, 'plain');
  assert.ok(!a.seen[0].figures && !a.seen[0].exec);
  // exactly the jail options a run with no figures grant at all gets
  const b = await codexRun(T.tkCapsFor({ read: { roots: [] }, agent: 'codex', channel: 'api', figures: false }), { version: '0.0.1', helper: false });
  assert.deepEqual(Object.keys(a.seen[0]).sort(), Object.keys(b.seen[0]).sort());
  assert.equal(a.seen[0].run, b.seen[0].run);
  assert.match(O.codexRunFor({ caps: link, version: '0.0.1', helper: false }).note, new RegExp(O.CODEX_SEARCH_OFF_SAY));
  const c = await codexRun(capsFor('plot y = sin(x)', 'codex'), { version: '0.0.1', helper: false });
  assert.equal(c.r.error, O.CODEX_FIGURES_OFF_SAY);
  assert.equal(c.seen.length, 0);
});
test('Codex with its helper: a plot instruction gets figures as before; a link-only one does not', async () => {
  const ok = { version: O.CODEX_NOTES_VERSION };
  const p = await codexRun(capsFor('plot y = sin(x)', 'codex'), ok);
  assert.equal(p.seen[0].run, 'figures');
  assert.ok(p.seen[0].figures);
  const l = await codexRun(capsFor('link to my post', 'codex'), ok);
  assert.equal(l.seen[0].run, 'web-helper');
  assert.ok(!l.seen[0].figures);
});
test('Claude: a plot instruction gets the figures capability and file tools; a link-only one gets neither', () => {
  assert.equal(capsFor('plot y = sin(x)', 'claude'), 'web+figures');
  assert.equal(capsFor('link to my post', 'claude'), 'web');
  const { g } = G();
  const plain = O.oneshotCommand('claude', { caps: 'web', dir: '/tmp/x', out: '/tmp/y' });
  assert.ok(!plain.args.join(' ').includes('Write('));
  assert.ok(JSON.parse(plain.args[plain.args.indexOf('--settings') + 1]).permissions.deny.includes('Write'));
});

test('the prompt: figures guidance only with the capability, naming the layout; nothing else changes', () => {
  const base = draftPrompt({ instruction: 'plot it', context: 'x [GAP]', caps: 'web', style: '' });
  const withF = draftPrompt({ instruction: 'plot it', context: 'x [GAP]', caps: 'web+figures', figures: { name: 'demo' }, style: '' });
  assert.ok(!base.includes('FIGURES.'));
  assert.ok(withF.includes('FIGURES.') && withF.includes('_code/demo/') && withF.includes('assets/plots/demo/') && withF.includes('assets/imgs/demo/'));
  assert.ok(withF.includes('<iframe src="/assets/plots/demo/<file>.html"'));
  assert.ok(base.includes('cannot write, edit or create any file'));
  assert.ok(!withF.includes('cannot write, edit or create any file'));
  assert.match(figuresGuidance('codex', { name: 'demo' }), /write_figure/);
});

// ---- Discuss and the Hub: the same capability, one implementation ----
test('essayNameFor: kept name first, else the title, never a folder that holds files; a number is added', () => {
  const taken = new Set(['my-plot']);
  assert.equal(F.essayNameFor({ stored: 'kept-name', title: 'Other', taken: n => taken.has(n) }), 'kept-name');
  assert.equal(F.essayNameFor({ title: 'My Plot!', taken: n => taken.has(n) }), 'my-plot-2');
  assert.equal(F.essayNameFor({ title: 'Ünïcode Title', taken: () => false }), 'unicode-title');
  assert.equal(F.essayNameFor({ title: '', taken: () => false }), 'figures');
  assert.equal(F.essayNameFor({ stored: '../evil', title: 'x', taken: () => false }), 'x', 'a stored name that is no folder name is not used');
  const b = blog();
  fs.mkdirSync(b.dirs.plots, { recursive: true }); fs.writeFileSync(path.join(b.dirs.plots, 'a.html'), '<p>');
  assert.equal(F.figureNameTaken(b.base, 'demo'), true);
  assert.equal(F.figureNameTaken(b.base, 'nothing'), false);
  assert.deepEqual(Object.keys(F.figureDirs(b.base, 'demo')), ['code', 'plots', 'imgs']);
});

test('a Discuss gap: the prompt carries the guidance only with figures; the answer lists what stands and the gap records it', async () => {
  const b = blog('talk');
  const grant = grantOf(b);
  const withF = gapPrompt({ instruction: 'plot x', comment: 'c [GAP]', caps: 'web+figures', figures: { name: 'talk' }, style: '' });
  assert.ok(withF.includes('FIGURES.') && withF.includes('assets/plots/talk/'));
  assert.ok(!gapPrompt({ instruction: 'plot x', comment: 'c [GAP]', caps: 'web', style: '' }).includes('FIGURES.'));
  const gap = { id: 'g1', agent: 'claude', instruction: 'plot x', mode: 'pending' };
  const ask = async () => {
    fs.writeFileSync(path.join(b.dirs.plots, 'p.html'), '<html><script>1</script></html>');
    fs.writeFileSync(path.join(b.dirs.plots, 'bad.html'), '<script src="https://x.example/a.js"></script>');
    return { ok: true, text: 'See the figure.' };
  };
  const r = await askForGap({ gap, msgText: 'hello\n/tk-claude plot x\n', page: { url: 'https://x.example/', title: 'T' }, agent: 'claude', ask, caps: 'web+figures', figures: grant });
  assert.equal(r.mode, 'filled-by-agent');
  assert.deepEqual(r.figures.map(f => f.path), ['assets/plots/talk/p.html']);
  assert.equal(fs.existsSync(path.join(b.dirs.plots, 'bad.html')), false);
  gapMove(gap, 'filled-by-agent', { text: r.text, agent: 'claude', at: r.at, figures: r.figures });
  assert.deepEqual(gap.figures, [{ path: 'assets/plots/talk/p.html', change: 'created', bytes: 31 }]);
  const again = { id: 'g2', agent: 'claude', instruction: 'x', mode: 'filled-by-agent', text: 't', figures: [{ path: 'a', change: 'created', bytes: 1 }] };
  gapMove(again, 'pending');
  assert.ok(!('figures' in again), 'asking again clears them');
  // no figures asked: nothing scanned, nothing recorded
  const plain = await askForGap({ gap, msgText: 'hello\n/tk-claude plot x\n', page: { url: 'https://x.example/', title: 'T' }, agent: 'claude', ask: async () => ({ ok: true, text: 'Plain.' }), caps: 'web' });
  assert.ok(!('figures' in plain));
});

test('the note records the figures its passages made as blyg_figures, and only valid paths', () => {
  const lines = blygKeyLines({ generated: [{ at: '2026-01-01T00:00:00Z', figures: ['assets/plots/talk/p.html', '_code/talk/p.js', '../../etc/passwd', 'assets/plots/x/y/z.html', 'index.html'] }, { figures: ['assets/plots/talk/p.html'] }] });
  const at = lines.indexOf('blyg_figures:');
  assert.deepEqual(lines.slice(at + 1), ['  - "assets/plots/talk/p.html"', '  - "_code/talk/p.js"']);
  assert.ok(!blygKeyLines({ generated: [{ at: '2026-01-01T00:00:00Z' }] }).includes('blyg_figures:'));
});
