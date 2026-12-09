// library-gap.test.mjs — the agent passage of the owner's own comment on a saved book, asked again or reworded (hub-link `library-gap`), and the note's prompts choice,
// through the real companion with the stand-in agent (oneshot-stub), the draft note entry kept in step in place:
// (the setup below is hub-link-library-publish's)
// the wire field and its refusals, the comment-only and notes-only paths, and the publish that rides the publish queue (the fake command set in a
// throwaway git checkout on wip): the first publish is a new post, the second a new version of it, a hand-edited note is refused in plain words
// with the comment kept in the draft. The Hub's own reply record is not involved (the signed routes are called directly).
//
//   node test/library-gap.test.mjs
//
// Invented records only; no network; no real site (the real scripts/blyg-publish was run only by hand, plan only, on a scratch clone).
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
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'libgap', waitMs: 20000 });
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
let T1 = '';

await test('a /tk comment kept in the notes: its passage names its agent, the message is marked the owner\'s own, the entry is in the note once', async () => {
  answer('First answer.');
  const c = await comment({ into: 'notes', comment: 'Why is this so?\n/tk-claude explain it in a line' });
  assert.equal(c.status, 200, c.body);
  await waitFor(async () => (await notes()).entries === 1, 'the entry');
  const t = (await section()).threads[0]; T1 = t.id;
  assert.equal(t.msgs[0].mine, true);
  const b = await settledPassage(T1, /First answer/);
  assert.equal(b.agent, 'claude'); assert.equal(b.instruction, 'explain it in a line');
  const text = noteText();
  assert.equal(count(text, 'First answer.'), 1); assert.equal(count(text, 'explain it in a line'), 1);
  assert.match(text, /^blyg_generated:/m); assert.match(text, /^blyg_prompts: locked$/m);
});

await test('Run again: the passage is written again and the note entry is made again IN PLACE (one entry, one passage, the old one gone)', async () => {
  answer('Second answer.');
  const r = await send('library-gap', { key: bookKey, ...await gapOf(T1), action: 'redo' });
  assert.equal(r.status, 200, r.body);
  assert.equal((await passage(T1)).state, 'pending', 'the gap\'s own mode is the state: asked again');
  await settledPassage(T1, /Second answer/);
  await waitFor(async () => noteText().includes('Second answer.'), 'the note entry follows');
  const text = noteText();
  assert.equal(count(text, 'First answer.'), 0); assert.equal(count(text, 'Second answer.'), 1);
  assert.equal(count(text, 'From the phone') + count(text, 'Why is this so?'), 1, 'the owner\'s words once');
  assert.equal((await notes()).entries, 1, 'never a second entry');
  assert.equal(count(text, 'blyg_generated:'), 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.botference', 'plugin', 'library-notes.json'), 'utf8'))[bookKey].entries.length, 1);
  assert.equal(git(top, 'log', '--oneline').split('\n').filter(l => /a passage written again/.test(l)).length, 1);
  assert.equal(git(top, 'status', '--porcelain', '--untracked-files=no').trim(), '', 'committed, nothing left modified');
});

await test('Edit instruction: the instruction in the comment is changed, the new one is asked, the entry follows (same entry, new instruction and passage)', async () => {
  answer('Third answer.');
  const g = await gapOf(T1);
  const r = await send('library-gap', { key: bookKey, ...g, action: 'edit', instruction: 'say it as a haiku' });
  assert.equal(r.status, 200, r.body);
  const b = await settledPassage(T1, /Third answer/);
  assert.equal(b.instruction, 'say it as a haiku');
  const t = await threadOf(T1);
  assert.match(t.msgs[0].text, /^\/tk-claude say it as a haiku$/m); assert.match(t.msgs[0].text, /^Why is this so\?/);
  await waitFor(async () => noteText().includes('Third answer.'), 'the note entry follows');
  const text = noteText();
  assert.equal(count(text, 'say it as a haiku'), 1); assert.equal(count(text, 'explain it in a line'), 0); assert.equal(count(text, 'Second answer.'), 0);
  assert.equal((await notes()).entries, 1); assert.equal(count(text, 'blyg_generated:'), 1);
});

await test('the refusals: an empty instruction, a passage that is not there, an agent\'s own message, a request with no signature (a guest)', async () => {
  const g = await gapOf(T1);
  assert.equal((await send('library-gap', { key: bookKey, ...g, action: 'edit', instruction: '   ' })).status, 400);
  assert.equal((await send('library-gap', { key: bookKey, ...g, gap: 'g9-nothere', action: 'redo' })).status, 404);
  assert.equal((await send('library-gap', { key: bookKey, ...g, action: 'sing' })).status, 400);
  assert.equal((await send('library-gap', { key: bookKey, thread_id: 'nope', ts: g.ts, gap: g.gap, action: 'redo' })).status, 404);
  // a message of the thread that the link did not file as the owner's own: refused
  const t = await threadOf(T1);
  const rep = await POST(S, '/reply', { url: BOOK_URL, thread_id: T1, text: '/tk-claude pretend this is yours' });
  const after = await threadOf(T1);
  const other = after.msgs.find(m => m.ts !== t.msgs[0].ts && !m.mine);
  if (other) { const w = await send('library-gap', { key: bookKey, thread_id: T1, ts: other.ts, gap: g.gap, action: 'redo' }); assert.ok([403, 404].includes(w.status), w.body); }
  assert.ok(rep.status === 200 || rep.status === 403 || rep.status === 400);
  // no signature: a guest of the companion, or anyone, is refused before anything is read
  const raw = await new Promise((resolve, reject) => { const text = JSON.stringify({ key: bookKey, ...g, action: 'redo' });
    const rq = http.request(S + '/hub-link/library-gap', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), host: PUBLIC } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); }); rq.on('error', reject); rq.end(text); });
  assert.ok(raw === 401 || raw === 403, `unsigned: ${raw}`);
  assert.equal(count(noteText(), 'Third answer.'), 1, 'nothing changed');
});

await test('a note edited by hand: the block cannot be found exactly, the note is left alone and the thread says so', async () => {
  const abs = path.join(top, '_notes', noteFiles()[0]);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('Third answer.', 'Third answer, as I fixed it.'));
  git(top, 'commit', '-q', '-am', 'my own edit');
  const before = fs.readFileSync(abs, 'utf8');
  answer('Fourth answer.');
  assert.equal((await send('library-gap', { key: bookKey, ...await gapOf(T1), action: 'redo' })).status, 200);
  await settledPassage(T1, /Fourth answer/);
  const t = await waitFor(async () => { const x = await threadOf(T1); return x.note_say ? x : null; }, 'the thread says the note was not changed');
  assert.equal(t.note_say, 'Your notes were edited by hand, so the passage there was not changed.');
  assert.equal(fs.readFileSync(abs, 'utf8'), before, 'the note is as the owner left it');
  assert.equal((await notes()).entries, 1);
});

await test('a published note is not published again by a rerun: the draft side changes, the thread says the published one still shows the earlier passage', async () => {
  // (the owner's edit above is put back, so the note is the writer\'s again; then it is published, and a new comment is added to it as a draft)
  const abs = path.join(top, '_notes', noteFiles()[0]);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('Third answer, as I fixed it.', 'Fourth answer.'));
  git(top, 'commit', '-q', '-am', 'put back');
  // a fresh thread is the one whose entry is added after publishing
  const p = await comment({ into: 'publish', comment: 'Publish this.' });
  const pr = await send('publish', { rid: p.json.rid });
  assert.equal(pr.status, 200, pr.body);
  const done = await settled(p.json.rid);
  assert.equal(done.state, 'published', JSON.stringify(done));
  const ran = fs.readFileSync(log, 'utf8');
  answer('Late answer.');
  const c = await comment({ into: 'notes', comment: 'A later thought.\n/tk-claude be brief', quote: 'A moth came to the lamp and stayed.' });
  await waitFor(async () => (await notes()).entries === 3, 'the later entry');
  const late = (await section()).threads.find(t => t.id !== T1 && t.msgs[0].text.startsWith('A later thought'));
  await settledPassage(late.id, /Late answer/);
  answer('Later again.');
  assert.equal((await send('library-gap', { key: bookKey, ...await gapOf(late.id), action: 'redo' })).status, 200);
  await settledPassage(late.id, /Later again/);
  const t = await waitFor(async () => { const x = await threadOf(late.id); return x.note_say ? x : null; }, 'the thread says the published notes still show the earlier passage');
  assert.equal(t.note_say, 'The published notes still show the earlier passage; it changes when you next publish.');
  assert.equal(count(noteText(), 'Later again.'), 1); assert.equal(count(noteText(), 'Late answer.'), 0);
  assert.equal(fs.readFileSync(log, 'utf8'), ran, 'nothing was published by the rerun');
  assert.equal((await notes()).phase, 'published');
});

await test('the note\'s prompts choice: one value for the whole note, remembered per document, kept by later entries, refused when it is not a named choice', async () => {
  assert.equal((await send('library-notes', { key: bookKey, prompts: 'sometimes' })).status, 400);
  const r = await send('library-notes', { key: bookKey, prompts: 'shown' });
  assert.equal(r.status, 200, r.body); assert.equal(r.json.notes.prompts, 'shown');
  assert.match(noteText(), /^blyg_prompts: shown$/m); assert.equal(count(noteText(), 'blyg_prompts:'), 1);
  answer('Yet another.');
  await comment({ into: 'notes', comment: 'One more.\n/tk-claude again', quote: 'A moth came to the lamp and stayed.' });
  await waitFor(async () => (await notes()).entries === 4, 'one more entry');
  assert.match(noteText(), /^blyg_prompts: shown$/m, 'a later entry keeps the choice');
  assert.equal((await notes()).prompts, 'shown');
  const back = await send('library-notes', { key: bookKey, prompts: 'locked' });
  assert.equal(back.json.notes.prompts, 'locked'); assert.match(noteText(), /^blyg_prompts: locked$/m);
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
