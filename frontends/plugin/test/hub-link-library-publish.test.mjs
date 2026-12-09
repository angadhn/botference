// hub-link-library-publish.test.mjs — a comment on a saved book, sent from the Hub with `into` (comment | notes | publish), through the real companion:
// the wire field and its refusals, the comment-only and notes-only paths, and the publish that rides the publish queue (the fake command set in a
// throwaway git checkout on wip): the first publish is a new post, the second a new version of it, a hand-edited note is refused in plain words
// with the comment kept in the draft. The Hub's own reply record is not involved (the signed routes are called directly).
//
//   node test/hub-link-library-publish.test.mjs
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
const { test, waitFor, tmp, startServer, cleanup, passed, failures, SECRETS } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'hublibpub', waitMs: 20000 });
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

await test('`into` is one of comment, notes, publish; the old tick `notes: true` still means notes; nothing else is taken', async () => {
  assert.equal((await comment({ into: 'maybe' })).status, 400);
  assert.equal((await comment({ into: 'comment', notes: 'yes' })).status, 400);
  const a = await comment({ into: 'comment' });
  assert.equal(a.status, 200, a.body); assert.equal(a.json.into, 'comment');
  assert.equal(noteFiles().length, 0, 'Comment only: nothing in the notes');
  assert.equal((await notes()).exists, false);
  const b = await comment({ notes: true, comment: 'An old Hub ticked the box.' });
  assert.equal(b.json.into, 'notes');
  await waitFor(async () => (await notes()).entries === 1, 'the entry');
  assert.equal(noteFiles().length, 1);
  assert.equal((await notes()).phase, 'draft');
});

await test('Save to notes: a draft entry; Publish is not offered for it (a press of it is refused)', async () => {
  const c = await comment({ into: 'notes', comment: 'Saved only.' });
  await waitFor(async () => (await notes()).entries === 2, 'the second entry');
  const p = await send('publish', { rid: c.json.rid });
  assert.equal(p.json.state, 'saved'); assert.equal(p.json.press.refused, 'not-set-up');
  assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', '', 'nothing was run on the site');
});

let first = '';
await test('Publish: the two earlier entries and this one go out as a NEW post through the queue; the Hub is told queued → published with the address', async () => {
  const c = await comment({ into: 'publish', comment: 'The one I publish.' });
  assert.equal(c.status, 200, c.body); assert.equal(c.json.state, 'saved');
  assert.equal((await notes()).entries, 2, 'not added until Publish is pressed (after the preview)');
  const p = await send('publish', { rid: c.json.rid });
  assert.equal(p.status, 200, p.body);
  assert.ok(['queued', 'publishing', 'published'].includes(p.json.state), p.body);
  const done = await settled(c.json.rid);
  assert.equal(done.state, 'published', JSON.stringify(done));
  assert.match(done.address, /^https:\/\/site\.example\.test\/b\//);
  const s = await notes();
  assert.equal(s.phase, 'published'); assert.equal(s.version, 1); assert.equal(s.address, done.address);
  const files = noteFiles(); assert.equal(files.length, 1, `the draft is gone: ${files}`);
  first = files[0];
  const text = fs.readFileSync(path.join(top, '_notes', first), 'utf8');
  assert.match(text, /^blyg: true$/m); assert.match(text, /^released: "\d{4}-\d\d-\d\d"$/m);
  assert.doesNotMatch(text, /library_key|blyg_stub_of|In response|bfp-book/);
  for (const w of ['An old Hub ticked the box.', 'Saved only.', 'The one I publish.']) assert.match(text, new RegExp(w));
  assert.deepEqual(JSON.parse('[' + fs.readFileSync(log, 'utf8').trim().split('\n').join(',') + ']').map(c => c.step), ['prepare', 'plan', 'apply', 'publish']);
  git(top, 'add', '--', `_notes/${first}`); git(top, 'commit', '-q', '-m', 'stage', '--', `_notes/${first}`);   // (what --prepare-note does)
});

await test('Publish again: a new VERSION of the same post, through the edit commands; an agent comment is never added', async () => {
  const c = await comment({ into: 'publish', comment: 'Version two.', quote: 'The moth left at dawn.', section: 2 });
  const p = await send('publish', { rid: c.json.rid });
  assert.equal(p.status, 200, p.body);
  const done = await settled(c.json.rid);
  assert.equal(done.state, 'published', JSON.stringify(done)); assert.equal(done.version, 2);
  assert.equal((await notes()).version, 2);
  assert.equal(noteFiles().join(), first, 'the same file');
  assert.deepEqual(JSON.parse('[' + fs.readFileSync(log, 'utf8').trim().split('\n').join(',') + ']').map(x => x.step).slice(4), ['prepare', 'plan_edit', 'apply_edit', 'publish_edit']);
  const ag = await comment({ into: 'publish', comment: '@claude what is the lamp?' });
  const r = await send('publish', { rid: ag.json.rid });
  assert.equal(r.json.state, 'saved'); assert.equal(r.json.press.refused, 'not-added');
  assert.match(r.json.press.say, /not added to your notes/);
  assert.doesNotMatch(fs.readFileSync(path.join(top, '_notes', first), 'utf8'), /what is the lamp/);
});

await test('a note edited by hand: Publish is refused in plain words, the comment stays in the draft, and nothing is queued', async () => {
  git(top, 'add', '-A'); try { git(top, 'commit', '-q', '-m', 'stage v2'); } catch { /* nothing */ }
  const abs = path.join(top, '_notes', first);
  fs.writeFileSync(abs, fs.readFileSync(abs, 'utf8').replace('Version two.', 'Version two, mended by hand.'));
  git(top, 'commit', '-qam', 'owner edit');
  const before = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
  const c = await comment({ into: 'publish', comment: 'Refused for now.' });
  const p = await send('publish', { rid: c.json.rid });
  assert.equal(p.json.state, 'saved'); assert.equal(p.json.press.refused, 'cannot-add-outside');
  assert.match(p.json.press.say, /edited by hand/); assert.match(p.json.press.say, /saved in your notes as a draft/);
  assert.match(fs.readFileSync(abs, 'utf8'), /Refused for now\./);
  assert.equal(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length, before, 'nothing ran on the site');
  assert.equal((await notes()).publish.why, 'cannot-add-outside');
});

cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
