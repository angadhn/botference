// figures-compose-server.test.mjs — a plot made by a Hub gap through the real companion, and the note it ends up in. (Modelled on hub-link-compose-server.test.mjs: a stand-alone post from the Hub through the real companion (`reply {compose: true}`): filed as a
// thread on ONE private page record at a constant address under the Hub's own origin (never fetched), an agent line filled, the draft
// read back, discarded, published once however many times it is sent, and the note is a plain short post: front matter, the owner's
// words and the agent's box, and nothing of that page. A throwaway notes folder, the fake command set, the stand-in one-shot; no network.
//
//   node test/hub-link-compose-server.test.mjs
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createHarness, GET, POST } from './harness.mjs';
import { makeRig, FAKE } from './blyg-rig.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'figcompose', waitMs: 20000 });
const PUBLIC = 'companion.example.com';
const HUB = 'https://blog.example.com';
const SYNTH = `${HUB}${L.HUB_COMPOSE_PATH}`;
const rig = makeRig({ confirm: 'never' });
const root = tmp('root');
{
  const file = path.join(root, '.botference', 'plugin', 'config.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const edit = Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '{changelog}']]));
  fs.writeFileSync(file, JSON.stringify({ author: 'owner', blyg_home: { ...rig.home, commands: { ...rig.home.commands, ...edit }, confirm: 'never', plan_guard: ['--only-note'] } }));
}
const srv = await startServer({ root, args: ['--hosted'], env: { PLUGIN_EXTENSION_IDS: 'ponmlkjihgfedcbaponmlkjihgfedcba', PLUGIN_BLYG_CHECKS: 'off',
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl'),
  PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl'),
  PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000' } });
const S = srv.base;
assert.equal(cli(['pair', '--hub', HUB, '--publish', 'one-click', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: () => {} }), 0);
const key = L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`;
  const text = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key, p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(b) }));
    });
    rq.on('error', reject); rq.end(text);
  });
}
const status = async (rid, text = false) => (await send('status', { rids: [rid], ...(text ? { text: true } : {}) })).json.replies[0];
const notes = () => fs.readdirSync(rig.folder).map(n => fs.readFileSync(path.join(rig.folder, n), 'utf8'));


const PLOT = '<html><body><svg width="10" height="10"><circle r="3"/></svg><script>var a=1;</script></body></html>';
fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), JSON.stringify([
  { root: rig.top, tree: 'assets/plots', file: 'wave.html', content: PLOT },
  { root: rig.top, tree: '_code', file: 'wave.js', content: 'var a = 1;\n' },
  { root: rig.top, tree: 'assets/plots', file: 'evil.html', content: '<script src="https://evil.example/x.js"></script>' },
  { root: rig.top, tree: 'assets/plots', file: 'run.sh', content: 'rm -rf /' },
]));
fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'The figure shows a wave.\n\n<iframe src="/assets/plots/PLACEHOLDER/wave.html" title="A wave" height="500"></iframe>\n\nMove it.');
const tree = d => { try { return fs.readdirSync(path.join(rig.top, d)); } catch { return []; } };

await test('A HUB GAP THAT ASKS FOR A PLOT writes it in the three folders of the site checkout, nowhere else, and bad files are taken back', async () => {
  const r = await send('reply', { rid: 'rid-fig-draft-01', compose: true, comment: 'Mine.\n/tk-claude plot a wave', intent: 'draft' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await waitFor(async () => { const x = await status('rid-fig-draft-01', true); return x.fill === 'ready' ? x : null; }, 'the passage filled', 30000);
  const dirs = tree('assets/plots');
  assert.equal(dirs.length, 1, dirs.join());
  const name = dirs[0];
  assert.deepEqual(tree(`assets/plots/${name}`), ['wave.html']);
  assert.deepEqual(tree(`_code/${name}`), ['wave.js']);
  assert.equal(fs.readFileSync(path.join(rig.top, 'assets/plots', name, 'wave.html'), 'utf8'), PLOT);
  const log = fs.readFileSync(path.join(root, 'oneshot.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).pop();
  assert.ok(log.argv.some(a => a.includes('Write(/')), 'the file tools were given, narrowed by rule');
  assert.ok(log.input.includes('FIGURES.'));
  const page = (await GET(S, '/page?url=' + encodeURIComponent(SYNTH))).json;
  const gap = page.threads.flatMap(t => t.msgs).flatMap(m => m.gaps || []).find(g => g.mode === 'filled-by-agent');
  assert.deepEqual(gap.figures.map(f => f.path).sort(), [`_code/${name}/wave.js`, `assets/plots/${name}/wave.html`].sort());
  assert.equal(page.figures_names && Object.values(page.figures_names)[0], name, 'the name is kept for the conversation');
  assert.equal((await send('cancel', { rid: 'rid-fig-draft-01' })).json.state, 'cancelled');
});

await test('THE NOTE lists the figure files (blyg_figures) and the passage keeps its iframe; the plan allows them', async () => {
  const name = tree('assets/plots')[0];
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), fs.readFileSync(path.join(root, 'oneshot.jsonl.answer'), 'utf8').replace('PLACEHOLDER', name));
  const r = await send('reply', { rid: 'rid-fig-pub-0001', compose: true, comment: 'A plot post.\n/tk-claude plot a wave again', intent: 'publish' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const v = await waitFor(async () => { const x = await status('rid-fig-pub-0001'); return ['published', 'failed', 'saved'].includes(x.state) ? x : null; }, 'published', 60000);
  assert.equal(v.state, 'published', JSON.stringify(v));
  const note = notes().find(x => x.includes('A plot post.'));
  assert.match(note, /blyg_figures:\n  - "(?:_code|assets\/plots)\/[a-z0-9-]+\/wave\.(?:js|html)"/, note);
  // (the passage keeps its iframe in the escaped form the site's build decodes: AgentMarkdown.prepare)
  assert.match(note, /&lt;iframe src="\/assets\/plots\/[a-z0-9-]+\/wave\.html" title="A wave" height="500">&lt;\/iframe>/, note);
  assert.ok(!note.includes('evil.example'));
});

await test('A HUB GAP MAY RUN CODE only when the companion names a plots interpreter (plots_python in config.json): Bash for it alone, the guidance names it, the checkout is compared', async () => {
  const cfgFile = path.join(root, '.botference', 'plugin', 'config.json');
  const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
  const log = () => fs.readFileSync(path.join(root, 'oneshot.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).pop();
  // not set: the earlier tests ran with no Bash (above); set it
  const pyDir = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(root), 'bf-hubpy-')));
  fs.mkdirSync(path.join(pyDir, 'bin')); fs.copyFileSync('/bin/sh', path.join(pyDir, 'bin', 'python'));
  const py = path.join(pyDir, 'bin', 'python');
  fs.writeFileSync(cfgFile, JSON.stringify({ ...cfg, plots_python: py }));
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'Done.');
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), '[]');
  const r = await send('reply', { rid: 'rid-fig-run-0001', compose: true, comment: 'Mine.\n/tk-claude plot a wave', intent: 'draft' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await waitFor(async () => { const x = await status('rid-fig-run-0001', true); return x.fill === 'ready' ? x : null; }, 'the passage filled', 30000);
  const l = log();
  const settings = JSON.parse(l.argv[l.argv.indexOf('--settings') + 1]).permissions;
  assert.ok(l.argv[l.argv.indexOf('--tools') + 1].split(',').includes('Bash'));
  assert.ok(settings.allow.includes(`Bash(${py} *)`) && settings.deny.includes('Bash(git *)') && settings.deny.includes('Bash(gh *)') && !settings.deny.includes('Bash'));
  assert.ok(l.input.includes('YOU MAY RUN CODE') && l.input.includes(py) && l.input.includes('THEN RUN YOUR SCRIPT'));
  assert.match(l.cwd, /\/_code\/[a-z0-9-]+$/, 'started in the essay\'s code folder');
  assert.equal((await send('cancel', { rid: 'rid-fig-run-0001' })).json.state, 'cancelled');
  // set back to nothing: a later gap has no Bash and no guidance of running
  fs.writeFileSync(cfgFile, JSON.stringify(cfg));
  const r2 = await send('reply', { rid: 'rid-fig-run-0002', compose: true, comment: 'Mine.\n/tk-claude plot a wave', intent: 'draft' });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  await waitFor(async () => { const x = await status('rid-fig-run-0002', true); return x.fill === 'ready' ? x : null; }, 'the passage filled', 30000);
  const l2 = log();
  assert.ok(!l2.argv[l2.argv.indexOf('--tools') + 1].split(',').includes('Bash') && !l2.input.includes('YOU MAY RUN CODE'));
  await send('cancel', { rid: 'rid-fig-run-0002' });
});

await test('A HUB GAP THAT DOES NOT ASK FOR A FIGURE (only a link or text) is given no file tool and no figures guidance, though the site checkout would allow figures', async () => {
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'Done.');
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), '[]');
  const r = await send('reply', { rid: 'rid-fig-nofig-01', compose: true, comment: 'Mine.\n/tk-claude link to my earlier post on waves', intent: 'draft' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await waitFor(async () => { const x = await status('rid-fig-nofig-01', true); return x.fill === 'ready' ? x : null; }, 'the passage filled', 30000);
  const l = fs.readFileSync(path.join(root, 'oneshot.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x)).pop();
  assert.ok(!l.argv.join(' ').includes('Write(') && !l.input.includes('FIGURES.'));
  assert.ok(!l.argv[l.argv.indexOf('--tools') + 1].split(',').some(t => t === 'Write' || t === 'Edit' || t === 'Bash'));
  await send('cancel', { rid: 'rid-fig-nofig-01' });
});

// The stand-in CLI has no version and no helper, so on this server Codex cannot hold figures: the outage itself.
const logs = () => fs.readFileSync(path.join(root, 'oneshot.jsonl'), 'utf8').trim().split('\n').map(x => JSON.parse(x));
await test('CODEX WHERE FIGURES CANNOT BE HELD: a Hub passage with a text-only instruction is written, with no figures; one that reads as a plot says what it read as and what is missing', async () => {
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'A link, done.');
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), '[]');
  const n = logs().length;
  const r = await send('reply', { rid: 'rid-fig-codex-01', compose: true, comment: 'Mine.\n/tk-codex link to my earlier post on waves', intent: 'draft' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  const x = await waitFor(async () => { const v = await status('rid-fig-codex-01', true); return v.fill === 'ready' ? v : null; }, 'the passage was written', 30000);
  assert.match(JSON.stringify(x), /A link, done\./);
  const l = logs().slice(n);
  assert.equal(l.length, 1);
  assert.ok(!l[0].input.includes('FIGURES.') && !l[0].argv.join(' ').includes('figures'), 'no figures grant');
  await send('cancel', { rid: 'rid-fig-codex-01' });
  const r2 = await send('reply', { rid: 'rid-fig-codex-02', compose: true, comment: 'Mine.\n/tk-codex plot a wave', intent: 'draft' });
  assert.equal(r2.status, 200, JSON.stringify(r2.json));
  const y = await waitFor(async () => { const v = await status('rid-fig-codex-02', true); return v && v.fill !== 'pending' && v.fill !== 'writing' ? v : null; }, 'the plot passage failed', 30000);
  assert.ok(JSON.stringify(y).includes('This reads as asking for a figure (\u201cplot\u201d), and Codex cannot make figures on this install. Reword it, or ask Claude.'), JSON.stringify(y));
  assert.equal(logs().length, n + 1, 'no run was started for it');
  await send('cancel', { rid: 'rid-fig-codex-02' });
});

await test('THE DRAWER: a Codex text-only line is written; a plot line says what it read as; edited from a plot to a link, the redo runs with no figures and the files stay', async () => {
  const DRAWER = { origin: 'chrome-extension://ponmlkjihgfedcbaponmlkjihgfedcba', 'sec-fetch-site': 'cross-site' };
  const URL1 = 'https://example.com/figdrawer';
  await POST(S, '/page', { url: URL1, title: 'A story' }, DRAWER);
  const gapsOf = async rec => (await GET(S, '/page?url=' + encodeURIComponent(URL1))).json.threads.find(t => t.id === rec.id).msgs[0].gaps;
  // Claude plots (files are written), then the same message is edited to ask for a link
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'It shows a wave.');
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), JSON.stringify([{ root: rig.top, tree: 'assets/plots', file: 'drawer.html', content: PLOT }]));
  const t1 = (await POST(S, '/thread', { url: URL1, quote: 'A passage.', msg: { text: 'Mine.\n/tk-claude plot a wave' } }, DRAWER)).json;
  const rec = t1.thread || t1;
  const msg = () => (rec.msgs || [])[0];
  const got = await waitFor(async () => { const g = await gapsOf(rec); return g && g[0] && g[0].mode === 'filled-by-agent' ? g : null; }, 'the plot', 30000);
  const written = fs.readdirSync(path.join(rig.top, 'assets/plots')).flatMap(d => fs.readdirSync(path.join(rig.top, 'assets/plots', d)).map(f => `${d}/${f}`)).filter(f => f.endsWith('drawer.html'));
  assert.equal(written.length, 1, 'the plot is written');
  assert.ok(got[0].figures && got[0].figures.length);
  const m = (await GET(S, '/page?url=' + encodeURIComponent(URL1))).json.threads.find(t => t.id === rec.id).msgs[0];
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), '[]');
  const n = logs().length;
  const e = await POST(S, '/edit', { url: URL1, thread_id: rec.id, ts: m.ts, author: m.author, text: 'Mine.\n/tk-claude link to my earlier post' }, DRAWER);
  assert.equal(e.status, 200, JSON.stringify(e.json));
  await waitFor(async () => logs().length > n ? true : null, 'the redo ran', 30000);
  const l = logs()[n];
  assert.ok(!l.input.includes('FIGURES.') && !l.argv.join(' ').includes('Write('), 'the redo ran without figures');
  assert.ok(fs.existsSync(path.join(rig.top, 'assets/plots', written[0])), 'files already written stay');
  // Codex: text only is written; a plot says what it read as
  fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), 'Codex wrote this.');
  const c1 = (await POST(S, '/thread', { url: URL1, quote: 'Another.', msg: { text: 'Mine.\n/tk-codex link to my earlier post' } }, DRAWER)).json;
  const r1 = c1.thread || c1;
  await waitFor(async () => { const g = await gapsOf(r1); return g && g[0] && g[0].mode === 'filled-by-agent' ? g : null; }, 'the codex passage', 30000);
  const c2 = (await POST(S, '/thread', { url: URL1, quote: 'Third.', msg: { text: 'Mine.\n/tk-codex draw a chart of it' } }, DRAWER)).json;
  const r2 = c2.thread || c2;
  const f = await waitFor(async () => { const g = await gapsOf(r2); return g && g[0] && g[0].mode === 'failed' ? g : null; }, 'the plot refused', 30000);
  assert.equal(f[0].reason, 'This reads as asking for a figure (\u201cdraw\u201d), and Codex cannot make figures on this install. Reword it, or ask Claude.');
});

cleanup();
rig.done();
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
