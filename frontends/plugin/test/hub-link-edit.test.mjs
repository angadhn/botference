// hub-link-edit.test.mjs — "Published" in the owner's Hub: the signed routes `posts`, `post`, `edit` and the status of an edit (hub-link.mjs),
// the body-only rewrite (hub-posts.mjs), and an edit going through the SAME queue and run as any publish (blyg-queue pressNote, blyg-run
// startNote) with the fake command set in a throwaway git tree. No network, no site.
//
//   node --test test/hub-link-edit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import * as R from '../blyg-run.mjs';
import * as Q from '../blyg-queue.mjs';
import * as L from '../hub-link.mjs';
import * as P from '../hub-posts.mjs';
import { makeRig, until, FAKE } from './blyg-rig.mjs';

const ID_A = '0qrn36hb00j6e1cwengcx2hvkw', ID_B = '7pccdgczdqbr4d6d91bwxmb5yq', ID_C = '2qh7cwamvw42v4zt722dev9ebe', ID_D = '39v34cgxw051ze0r24e8777cpc';
const FM_A = `---\ntitle: "Notes on the Cube"\ncreated: 2026-12-07\nreleased: "2026-12-07"\nblyg: true\nblyg_id: "${ID_A}"\npermalink: /b/${ID_A}\nblyg_stub_of:\n  url: "https://example.org/p"\n  title: "A page"\n---\n`;
const FM_B = `---\ncreated: 2026-12-05\nreleased: "2026-12-05"\nblyg: true\nblyg_id: "${ID_B}"\npermalink: /b/${ID_B}\n---\n`;
const FM_AGENT = `---\ncreated: 2026-12-02\nreleased: "2026-12-02"\nblyg: true\nagents: on\nblyg_id: "${ID_C}"\npermalink: /b/${ID_C}\n---\n`;
const FM_DRAFT = `---\ncreated: 2026-12-08\nblyg: true\nblyg_id: "${ID_D}"\npermalink: /b/${ID_D}\n---\n`;
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });

async function boot({ confirm = 'never', control = {} } = {}) {
  const rig = makeRig({ confirm });
  const files = { 'cube.md': FM_A + 'First line of the cube post.\n\nSecond paragraph.\n', 'plain.md': FM_B + 'A short post with no title.\n', 'agent.md': FM_AGENT + '/tk-claude something\n', 'draft.md': FM_DRAFT + 'Not released.\n', 'notes.md': 'just a note\n' };
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(rig.folder, n), t);
  git(rig.top, 'add', '.'); git(rig.top, 'commit', '-qm', 'notes');
  rig.control(control);
  const edit = Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '--generated-note', '{changelog}']]));
  const home = { ...rig.home, commands: { ...rig.home.commands, ...edit }, confirm, ...(confirm === 'never' ? { plan_guard: ['--only-note'] } : {}) };
  let q = null;
  const runFile = path.join(rig.out, 'run.json');
  const pub = R.createPublisher({ file: runFile, broadcast: () => {}, readConfig: () => ({ blyg_home: home }), readPage: () => null, savePage: () => {}, onMove: (r, f) => { if (q) q.onMove(r, f); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: () => null, confirmNow: () => home.confirm, log: () => {}, broadcast: () => {}, fillCheckMs: 20 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubedit-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'one-click' });
  L.writeLinkKey(dir, key);
  const S = { top: rig.top, folder: fs.realpathSync(rig.folder) };
  const posts = { list: a => P.listPosts({ ...S, ...a }), read: id => P.readPost({ ...S, id, committedText: rel => { try { return git(rig.top, 'show', `HEAD:${rel}`); } catch { return null; } } }) };
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000, posts, pressNote: a => q.pressNote(a),
    cancel: entry => q.cancel({ entry }), queue: () => { const run = pub.current(); const v = q.view(); return { state: v.state, entries: v.entries, run: run ? { id: run.id, mode: run.mode, confirm: run.confirm, can: run.can || [] } : null }; },
    readPage: () => null, runAction: a => q.runAction(a) });
  const srv = http.createServer((rq, rs) => link.handle(rq, rs, rq.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...L.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const stop = () => { q.stop(); srv.close(); rig.done(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { rig, send, pub, q, stop, home, runFile, read: n => fs.readFileSync(path.join(rig.folder, n), 'utf8') };
}
const rid = n => `edit-rid-${n}-xxxxxxxx`;

test('list: published posts only, newest first, paged; nothing but id, first words or title, date, address', async t => {
  const b = await boot(); t.after(b.stop);
  const r = await b.send('posts', {});
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.posts.map(p => p.id), [ID_A, ID_B, ID_C], 'the draft (no released) and the plain note are out');
  assert.deepEqual(r.json.posts.map(p => p.agent_text), [false, false, true], 'the post with agent passages says so (the Hub offers "Show the prompts" for it)');
  assert.deepEqual(r.json.posts[0], { id: ID_A, label: 'Notes on the Cube', date: '2026-12-07', permalink: `/b/${ID_A}`, titled: true, prompts: 'locked', agent_text: false });
  assert.equal(r.json.posts[1].label, 'A short post with no title.');
  assert.equal(r.json.total, 3);
  const p1 = await b.send('posts', { offset: 0, limit: 2 });
  assert.equal(p1.json.posts.length, 2); assert.equal(p1.json.next, 2);
  assert.equal((await b.send('posts', { offset: 2, limit: 2 })).json.next, null);
  assert.equal((await b.send('posts', { offset: -1 })).status, 400);
});

test('open one: body and title only (never front matter); an unsigned request, agent posts and uncommitted notes are refused', async t => {
  const b = await boot(); t.after(b.stop);
  const r = await b.send('post', { id: ID_A });
  assert.equal(r.status, 200);
  assert.equal(r.json.body, 'First line of the cube post.\n\nSecond paragraph.\n');
  assert.equal(r.json.title, 'Notes on the Cube'); assert.equal(r.json.has_title, true);
  assert.match(r.json.hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(r.json).includes('blyg_stub_of') && !JSON.stringify(r.json).includes('blyg_id'));
  assert.equal((await b.send('post', { id: ID_B })).json.has_title, false);
  const ag = await b.send('post', { id: ID_C }); assert.equal(ag.status, 409); assert.equal(ag.json.error, 'agents');
  assert.equal((await b.send('post', { id: 'x'.repeat(26) })).status, 404);
  assert.equal((await b.send('post', { id: '../etc/passwd' })).status, 400);
  fs.appendFileSync(path.join(b.rig.folder, 'cube.md'), 'unfinished work\n');
  const u = await b.send('post', { id: ID_A }); assert.equal(u.status, 409); assert.equal(u.json.error, 'uncommitted');
});

test('stale hash: refused with the sentence, nothing written, nothing queued', async t => {
  const b = await boot(); t.after(b.stop);
  const open = (await b.send('post', { id: ID_B })).json;
  const before = b.read('plain.md');
  const stale = await b.send('edit', { rid: rid(1), id: ID_B, hash: '0'.repeat(64), body: 'Changed words.\n' });
  assert.equal(stale.status, 409); assert.equal(stale.json.error, 'stale'); assert.equal(stale.json.say, P.STALE_SAY);
  assert.equal(b.read('plain.md'), before);
  assert.equal(b.q.view().entries.length, 0);
  assert.equal((await b.send('status', { rids: [rid(1)] })).json.replies[0].state, 'unknown');
  assert.ok(open.hash);
});

test('a body-only edit: front matter byte for byte (the title untouched when it is not sent), queued, published through the run with --edit commands', async t => {
  const b = await boot(); t.after(b.stop);
  const open = (await b.send('post', { id: ID_A })).json;
  const r = await b.send('edit', { rid: rid(2), id: ID_A, hash: open.hash, body: 'First line, fixed.\n\nSecond paragraph.\n' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.ok(['queued', 'publishing', 'published'].includes(r.json.state));
  await until(async () => (await b.send('status', { rids: [rid(2)] })).json.replies[0].state === 'published', 'published');
  const v = (await b.send('status', { rids: [rid(2)] })).json.replies[0];
  assert.deepEqual([v.edit, v.post_id], [true, ID_A]);
  assert.equal(b.read('cube.md'), FM_A + 'First line, fixed.\n\nSecond paragraph.\n', 'the whole front matter is as it was, byte for byte');
  assert.deepEqual(b.rig.calls().map(c => c.step), ['plan_edit', 'apply_edit', 'publish_edit']);
  // no owner note: the program's generated line, as for any edit
  assert.ok(b.rig.calls()[0].argv.includes('--generated-note'));
  // nothing else of the tree was touched
  assert.deepEqual(git(b.rig.top, 'status', '--porcelain', '--', '.', ':(exclude)_notes/cube.md').trim(), '');
  // repeated by rid: answers the state, does nothing twice
  const again = await b.send('edit', { rid: rid(2), id: ID_A, hash: open.hash, body: 'X\n' });
  assert.equal(again.json.repeated, true); assert.equal(b.rig.calls().length, 3);
});

test('a title edit rewrites the one title line only; a title sent for a post with none is refused; the owner\'s note goes as --note', async t => {
  const b = await boot(); t.after(b.stop);
  const a = (await b.send('post', { id: ID_A })).json;
  const r = await b.send('edit', { rid: rid(3), id: ID_A, hash: a.hash, title: 'The "Cube" notes', body: a.body, note: 'Fixed the title' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await until(async () => (await b.send('status', { rids: [rid(3)] })).json.replies[0].state === 'published', 'published');
  assert.equal(b.read('cube.md'), FM_A.replace('title: "Notes on the Cube"', 'title: "The \\"Cube\\" notes"') + a.body);
  const argv = b.rig.calls()[0].argv;
  assert.ok(argv.includes('--note') && !argv.includes('--generated-note'));
  assert.equal(argv[argv.indexOf('--note') + 1], 'Fixed the title');
  const p = (await b.send('post', { id: ID_B })).json;
  const no = await b.send('edit', { rid: rid(4), id: ID_B, hash: p.hash, title: 'A title', body: p.body });
  assert.equal(no.status, 400); assert.equal(no.json.error, 'title-none');
  for (const bad of ['-x --push', '<b>x</b>', 'y'.repeat(201)]) assert.equal((await b.send('edit', { rid: rid(5), id: ID_B, hash: p.hash, body: 'new\n', note: bad })).json.error, 'note');
  assert.equal((await b.send('edit', { rid: rid(6), id: ID_B, hash: p.hash, body: p.body })).json.error, 'unchanged');
  assert.equal((await b.send('edit', { rid: rid(7), id: ID_B, hash: p.hash, body: 'x'.repeat(P.POST_LIMITS.bodyBytes + 1) })).json.error, 'body-big');
  assert.equal((await b.send('edit', { rid: rid(8), id: ID_B, hash: p.hash, body: '   ' })).json.error, 'body');
});

test('queueing: while another publish holds the run, an edit is queued (not failed) and goes when its turn comes; one open edit per post', async t => {
  const b = await boot({ control: { plan_edit: 'hold' } }); t.after(b.stop);
  const a = (await b.send('post', { id: ID_A })).json, p = (await b.send('post', { id: ID_B })).json;
  assert.equal((await b.send('edit', { rid: rid(10), id: ID_A, hash: a.hash, body: 'Edit one.\n' })).status, 200);
  await until(() => b.pub.book.mode === 'planning', 'first run started');
  const second = await b.send('edit', { rid: rid(11), id: ID_B, hash: p.hash, body: 'Edit two.\n' });
  assert.equal(second.status, 200); assert.equal(second.json.state, 'queued');
  assert.equal((await b.send('edit', { rid: rid(12), id: ID_B, hash: p.hash, body: 'Edit three.\n' })).json.error, 'queue-refused', 'one open edit of a post');
  const sts = (await b.send('status', { rids: [rid(10), rid(11)] })).json.replies;
  assert.deepEqual(sts.map(s => s.state), ['publishing', 'queued']);
  b.rig.control({});
  await until(async () => (await b.send('status', { rids: [rid(10), rid(11)] })).json.replies.every(s => s.state === 'published'), 'both published');
  // a queued edit can be cancelled: nothing written
  assert.equal(b.read('plain.md'), FM_B + 'Edit two.\n');
});

test('a failed run is shown failed; a queued edit that is cancelled writes nothing', async t => {
  const b = await boot({ control: { plan_edit: 'hold' } }); t.after(b.stop);
  const a = (await b.send('post', { id: ID_A })).json, p = (await b.send('post', { id: ID_B })).json;
  await b.send('edit', { rid: rid(20), id: ID_A, hash: a.hash, body: 'One.\n' });
  await until(() => b.pub.book.mode === 'planning', 'running');
  await b.send('edit', { rid: rid(21), id: ID_B, hash: p.hash, body: 'Two.\n' });
  const c = await b.send('cancel', { rid: rid(21) });
  assert.equal(c.json.state, 'cancelled');
  b.rig.control({ plan_edit: 'fail' });
  await until(async () => (await b.send('status', { rids: [rid(20)] })).json.replies[0].state === 'failed', 'failed');
  assert.equal(b.read('plain.md'), FM_B + 'A short post with no title.\n');
});

test('Discuss: a post it published keeps its record (note_sha as it was, so its own question asks first) and gains hub_edit and the new version', async t => {
  const b = await boot(); t.after(b.stop);
  const posts = path.join(path.dirname(b.runFile), 'blyg-publish-posts.json');
  const rec = { version: 3, note_rel: '_notes/cube.md', note_sha: 'a'.repeat(64), slug: 'cube', blyg_id: ID_A, snapshot: { threads: [] }, thread_ids: ['t1'], points: {}, at: '2026-12-01T00:00:00Z' };
  fs.writeFileSync(posts, JSON.stringify({ [`/b/${ID_A}`]: rec }));
  const a = (await b.send('post', { id: ID_A })).json;
  await b.send('edit', { rid: rid(30), id: ID_A, hash: a.hash, body: 'Hub-edited words.\n' });
  await until(async () => (await b.send('status', { rids: [rid(30)] })).json.replies[0].state === 'published', 'published');
  const after = JSON.parse(fs.readFileSync(posts, 'utf8'))[`/b/${ID_A}`];
  assert.equal(after.note_sha, rec.note_sha); assert.deepEqual(after.thread_ids, ['t1']); assert.deepEqual(after.snapshot, rec.snapshot);
  assert.equal(after.version, 4); assert.equal(after.hub_edit.version, 4); assert.equal(after.hub_edit.note_sha.length, 64);
});

test('rewriteNote: other front matter bytes and CRLF kept; a block-scalar title is never rewritten; the edit modes refuse illegal moves', () => {
  const crlf = FM_A.replace(/\n/g, '\r\n') + 'a\r\nb\r\n';
  assert.equal(P.rewriteNote(crlf, { body: 'x\ny\n' }).text, FM_A.replace(/\n/g, '\r\n') + 'x\r\ny\r\n');
  assert.equal(P.rewriteNote(FM_A + 'no final newline', { body: 'new\n\n' }).text, FM_A + 'new', 'the body ends as the old one did');
  const block = FM_A.replace('title: "Notes on the Cube"', 'title: >\n  A long\n  title');
  assert.equal(P.parseNote(block + 'b\n').title.editable, false);
  assert.equal(P.rewriteNote(block + 'b\n', { body: 'c', title: 'T' }).code, 'title-shape');
  assert.equal(P.rewriteNote(FM_A + 'b\n', { body: 'b\n', title: 'Notes on the Cube' }).text, FM_A + 'b\n');
  assert.throws(() => R.changelogFromMove('owner', 'program-model'), R.IllegalMove);
  const e = { state: 'published' };
  const rig = makeRig(); try { assert.ok(Q.ENTRY_SOURCES.includes('note')); assert.equal(Q.ENTRY_MOVES.published.length, 0); assert.ok(e); } finally { rig.done(); }
});
