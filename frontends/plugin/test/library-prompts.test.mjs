// library-prompts.test.mjs — "Show the prompts" / "Hide the prompts" for a PUBLISHED library note (hub-link `prompts-edit` with the note's own
// post id, which `library-notes` says as `post_id`), through the real companion with the stand-in agent and the fake command set in a throwaway
// git checkout on wip: the note's `blyg_prompts` line is the only change, through the queue's edit commands with the program's own changelog line,
// `--no-mentions`, the same version; refused while the note holds comments not published yet, edited by hand, or when nothing would change.
//
//   node test/library-prompts.test.mjs
// Invented records only; no network; no real site.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHarness, GET, POST } from './harness.mjs';
import { main as cli } from '../hub-link-cli.mjs';
import * as L from '../hub-link.mjs';
import { FAKE } from './blyg-rig.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'libprompts', waitMs: 20000 });
const Adapters = createRequire(import.meta.url)('../extension/adapters.js');
const env0 = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: env0 });

// the site: a throwaway checkout on wip, the fake command set
const top = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hlp-site-')));
git(top, 'init', '-q', '-b', 'main'); fs.mkdirSync(path.join(top, '_notes'));
fs.writeFileSync(path.join(top, '_notes', 'old.md'), '---\ncreated: 2020-01-01\nreleased: "2020-01-01"\nblyg: true\nblyg_id: "00000000000000000000000000"\n---\nAn old post.\n');
git(top, 'add', '-A'); git(top, 'commit', '-q', '-m', 'first'); git(top, 'checkout', '-q', '-b', 'wip');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hlp-out-'));
const log = path.join(out, 'calls.jsonl'), ctl = path.join(out, 'control.json'); fs.writeFileSync(ctl, '{}');
const cmd = s => [process.execPath, FAKE, log, ctl, s, '{note}'], cmdE = s => [process.execPath, FAKE, log, ctl, s, '{note}', '{changelog}'];
const home = { folder: path.join(top, '_notes'), filename: '${slug}.md', timezone: 'UTC', escape: 'liquid', confirm: 'never', plan_guard: ['--only-note'],
  commands: { prepare: cmd('prepare'), plan: cmd('plan'), apply: cmd('apply'), publish: cmd('publish'), plan_edit: cmdE('plan_edit'), apply_edit: cmdE('apply_edit'), publish_edit: cmdE('publish_edit'), discard: cmd('discard') } };

const PUBLIC = 'companion.example.com';
const root = tmp('hlp');
const env = { PLUGIN_PASSWORD: 'guest-pw', PLUGIN_OWNER_PASSWORD: 'owner-pw', PLUGIN_PUBLIC_HOSTNAMES: PUBLIC, PLUGIN_HUB_LINK_PER_MINUTE: '100000', PLUGIN_BRIDGE_POOL: '1',
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl'),
  PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl') };
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: home }));
const srv = await startServer({ root, args: ['--hosted'], env });
const S = srv.base;
assert.equal(cli(['pair', '--hub', 'https://blog.example.com', '--publish', 'one-click', '--companion', `https://${PUBLIC}`], { dir: SECRETS, say: () => {} }), 0);
const key = () => L.readLinkKey(SECRETS).key;
function send(route, body) {
  const p = `/hub-link/${route}`, text = JSON.stringify(body || {});
  return new Promise((resolve, reject) => {
    const rq = http.request(S + p, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC, ...L.signedHeaders(key(), p, text) } }, res => {
      let b = ''; res.on('data', c => { b += c; }); res.on('end', () => { let json = null; try { json = JSON.parse(b); } catch { } resolve({ status: res.statusCode, json, body: b }); });
    }); rq.on('error', reject); rq.end(text);
  });
}
const BOOK_URL = 'bfp-book://isbn/9780000000042';
const CHAPTERS = [{ index: 0, title: 'The Lamp', lines: ['The lamp was lit at dusk.', 'A moth came to the lamp and stayed.'] }, { index: 1, title: 'The Wall', lines: ['The moth left at dawn.', 'Nothing else moved in the house.'] }];
await POST(S, '/page', { url: BOOK_URL, title: 'An Invented Book', kind: 'book', article_meta: { author: 'A. Writer' } });
await POST(S, '/snapshot', { url: BOOK_URL, html: Adapters.bookSnapshotHtml(CHAPTERS) });
const bookKey = (await send('library', {})).json.books.find(b => b.kind === 'book').key;
let n = 0;
const comment = (extra = {}) => send('reply', { rid: `rid-lpub-${String(++n).padStart(6, '0')}`, library: bookKey, section: 1, start: 0, quote: 'The lamp was lit at dusk.', comment: 'From the phone.', intent: 'draft', ...extra });
const notes = async () => (await send('library-notes', { key: bookKey })).json.notes;
const settled = async rid => waitFor(async () => { const s = (await send('status', { rids: [rid] })).json.replies[0]; return ['published', 'failed', 'cancelled', 'saved'].includes(s.state) && s.state !== 'saved' ? s : null; }, `${rid} settled`);
const noteFiles = () => fs.readdirSync(path.join(top, '_notes')).filter(f => f !== 'old.md');

const ANSWER = `${path.join(root, 'oneshot.jsonl')}.answer`;
const answer = t => fs.writeFileSync(ANSWER, t);
const section = async () => (await send('library-section', { key: bookKey, n: 1 })).json;
const threadOf = async id => (await section()).threads.find(t => t.id === id);
const passage = async id => { const t = await threadOf(id); return t && t.msgs[0].blocks.find(b => b.kind === 'agent'); };
const noteText = () => fs.readFileSync(path.join(top, '_notes', noteFiles()[0]), 'utf8');
const count = (s, w) => s.split(w).length - 1;
const gapOf = async id => { const t = await threadOf(id); return { thread_id: id, ts: t.msgs[0].ts, gap: t.msgs[0].blocks.find(b => b.kind === 'agent').id }; };
const settledPassage = (id, textRe) => waitFor(async () => { const b = await passage(id); return b && b.state === 'filled-by-agent' && textRe.test(b.text) ? b : null; }, `the passage ${textRe}`);

const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)) : []);
let postId = '';

await test('a published note with an agent passage: the status says its post id; the notes are published as a new post', async () => {
  answer('An agent line.');
  const c = await comment({ into: 'publish', comment: 'Why is this so?\n/tk-claude explain it in a line' });
  assert.equal(c.status, 200, c.body);
  await waitFor(async () => { const v = (await send('status', { rids: [c.json.rid], text: true })).json.replies[0]; return v.fill === 'ready' ? v : null; }, 'the passage is written');
  const p = await send('publish', { rid: c.json.rid });
  assert.equal(p.status, 200, p.body);
  const done = await settled(c.json.rid);
  assert.equal(done.state, 'published', JSON.stringify(done));
  git(top, 'add', '-A'); try { git(top, 'commit', '-q', '-m', 'stage'); } catch { /* nothing */ }
  const s = await notes();
  assert.equal(s.phase, 'published'); assert.equal(s.version, 1); assert.equal(s.unpublished, 0);
  assert.match(s.post_id, /^[0-9a-z]{26}$/); postId = s.post_id;
  assert.equal(s.agent_text, true, 'the Hub offers the action only for a note that holds an agent passage');
  assert.match(noteText(), /^blyg_generated:/m);
  assert.deepEqual((await send('posts', {})).json.posts.filter(x => x.id === postId).map(x => [x.agent_text, x.prompts]), [[true, 'locked']]);
});

await test('Show the prompts: one line changes, the same version, a generated changelog line, every edit step told not to send mentions', async () => {
  const before = noteText();
  const nCalls = calls().length;
  const r = await send('prompts-edit', { rid: 'rid-lprompts-0001', id: postId, prompts: 'shown' });
  assert.equal(r.status, 200, r.body); assert.equal(r.json.edit, true);
  await waitFor(async () => { const v = (await send('status', { rids: ['rid-lprompts-0001'] })).json.replies[0]; return v.state === 'published' ? v : null; }, 'the republish');
  const after = noteText();
  assert.equal(after.replace(/^blyg_prompts: shown\n/m, ''), before.replace(/^blyg_prompts: locked\n/m, ''), 'only the prompts line differs');
  assert.match(after, /^blyg_prompts: shown$/m);
  const mine = calls().slice(nCalls);
  assert.deepEqual(mine.map(c => c.step), ['prepare', 'plan_edit', 'apply_edit', 'publish_edit'], 'the library path stages the note first, as for any library publish');
  for (const c of mine.filter(x => x.step !== 'prepare')) { assert.ok(c.argv.includes('--no-mentions'), `${c.step}: nobody is told`); assert.ok(c.argv.includes('The prompts are now shown.'), JSON.stringify(c.argv)); }
  const s = await notes();
  assert.deepEqual([s.version, s.prompts, s.phase, s.unpublished], [1, 'shown', 'published', 0], 'the same version: the site makes none for a change of only the prompts');
  // the Hub's list now says shown
  assert.deepEqual((await send('posts', {})).json.posts.filter(x => x.id === postId).map(x => x.prompts), ['shown']);
});

await test('refused: already that choice; a comment not published yet (it would go out with it)', async () => {
  const again = await send('prompts-edit', { rid: 'rid-lprompts-0002', id: postId, prompts: 'shown' });
  assert.deepEqual([again.status, again.json.error], [409, 'unchanged']);
  git(top, 'add', '-A'); try { git(top, 'commit', '-q', '-m', 'stage again'); } catch { /* nothing */ }
  answer('Another line.');
  await comment({ into: 'notes', comment: 'A later thought.\n/tk-claude be brief', quote: 'A moth came to the lamp and stayed.' });
  await waitFor(async () => (await notes()).unpublished === 1, 'the unpublished entry');
  git(top, 'add', '-A'); try { git(top, 'commit', '-q', '-m', 'stage entry'); } catch { /* nothing */ }
  const n0 = calls().length;
  const un = await send('prompts-edit', { rid: 'rid-lprompts-0003', id: postId, prompts: 'locked' });
  assert.deepEqual([un.status, un.json.error], [409, 'unpublished-entries'], un.body);
  assert.match(un.json.say, /not published yet/);
  assert.equal(calls().length, n0, 'nothing ran on the site');
  assert.match(noteText(), /^blyg_prompts: shown$/m, 'the note is as it was');
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
