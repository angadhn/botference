// hub-link-prompts.test.mjs — the post's prompts choice (blyg_prompts: locked | shown), changed after the Hub first drew it:
//   the `prompts` route (a saved draft's record, a reply still waiting in the queue: blyg-queue setPrompts),
//   the `prompts-edit` route (a published post republished with ONLY that line changed: blyg-run startPrompts through the queue's note
//   entry, the program's own changelog line, the same version, and `--no-mentions` on every edit step: nobody is told),
//   and the refusals (unchanged, no agent passage, hand-edited, changed since the Hub looked, bad value).
// Invented posts in a throwaway git tree with the fake command set. No network, no site.
//
//   node --test test/hub-link-prompts.test.mjs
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
import { makeRig, until, mine, FAKE } from './blyg-rig.mjs';

const ID_A = '0qrn36hb00j6e1cwengcx2hvkw', ID_B = '7pccdgczdqbr4d6d91bwxmb5yq', ID_C = '2qh7cwamvw42v4zt722dev9ebe';
const AGENT_FM = (id, prompts = '') => `---\ncreated: 2026-12-05\nreleased: "2026-12-05"\nblyg: true\nblyg_id: "${id}"\npermalink: /b/${id}\nblyg_generated:\n  - model: claude\n    at: 2026-12-05T10:00:00Z\n${prompts ? `blyg_prompts: ${prompts}\n` : ''}---\n`;
const FM_PLAIN = `---\ncreated: 2026-12-05\nreleased: "2026-12-05"\nblyg: true\nblyg_id: "${ID_B}"\npermalink: /b/${ID_B}\n---\n`;
const BODY = 'My words.\n\n[TK] say it plainly [=]An agent sentence.[/TK]\n';
const FILES = { 'agent.md': AGENT_FM(ID_A) + BODY, 'shown.md': AGENT_FM(ID_C, 'shown') + BODY, 'plain.md': FM_PLAIN + 'A plain short post.\n' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });

async function boot({ confirm = 'never', control = {}, pubExtra = {} } = {}) {
  const rig = makeRig({ confirm });
  const files = FILES;
  for (const [n, t] of Object.entries(files)) fs.writeFileSync(path.join(rig.folder, n), t);
  git(rig.top, 'add', '.'); git(rig.top, 'commit', '-qm', 'notes');
  rig.control(control);
  const edit = Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '--generated-note', '{changelog}']]));
  const home = { ...rig.home, commands: { ...rig.home.commands, ...edit }, confirm, ...(confirm === 'never' ? { plan_guard: ['--only-note'] } : {}) };
  let q = null;
  const runFile = path.join(rig.out, 'run.json');
  const pub = R.createPublisher({ file: runFile, broadcast: () => {}, readConfig: () => ({ blyg_home: home }), readPage: () => null, savePage: () => {}, onMove: (r, f) => { if (q) q.onMove(r, f); }, ...pubExtra });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: () => null, confirmNow: () => home.confirm, log: () => {}, broadcast: () => {}, fillCheckMs: 20 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubedit-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'one-click' });
  L.writeLinkKey(dir, key);
  const S = { top: rig.top, folder: fs.realpathSync(rig.folder) };
  const committed = rel => { try { return git(rig.top, 'show', `HEAD:${rel}`); } catch { return null; } };
  const posts = { list: a => P.listPosts({ ...S, ...a }), read: id => P.readPost({ ...S, id, committedText: committed }), readPrompts: id => P.readPostPrompts({ ...S, id, committedText: committed }) };
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000, posts, pressNote: a => q.pressNote(a), setEntryPrompts: a => q.setPrompts(a),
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
const rid = n => `prompts-rid-${n}-xxxxxxxx`;
const done = async (b, r) => { await until(async () => (await b.send('status', { rids: [r] })).json.replies[0].state === 'published', 'published'); return (await b.send('status', { rids: [r] })).json.replies[0]; };

test('the list says which posts hold an agent passage and what each one\'s prompts are', async t => {
  const b = await boot(); t.after(b.stop);
  const list = (await b.send('posts', {})).json.posts;
  const by = id => list.find(p => p.id === id);
  assert.deepEqual([by(ID_A).agent_text, by(ID_A).prompts], [true, 'locked'], 'absent is locked');
  assert.deepEqual([by(ID_C).agent_text, by(ID_C).prompts], [true, 'shown']);
  assert.deepEqual([by(ID_B).agent_text, by(ID_B).prompts], [false, 'locked']);
});

test('prompts-edit: ONLY the blyg_prompts line changes, a generated changelog line, the same version, --no-mentions on every edit step', async t => {
  const b = await boot(); t.after(b.stop);
  const posts = path.join(path.dirname(b.runFile), 'blyg-publish-posts.json');
  const before = b.read('agent.md');
  fs.writeFileSync(posts, JSON.stringify({ [`/b/${ID_A}`]: { version: 3, note_rel: '_notes/agent.md', note_sha: P.sha(before), slug: 'agent', blyg_id: ID_A, snapshot: { threads: [] }, thread_ids: ['t1'], points: {}, at: '2026-12-05T00:00:00Z' } }));
  const r = await b.send('prompts-edit', { rid: rid(1), id: ID_A, prompts: 'shown' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.edit, true);
  const v = await done(b, rid(1));
  assert.deepEqual([v.edit, v.post_id], [true, ID_A]);
  const after = b.read('agent.md');
  assert.equal(after, before.replace('---\n' + BODY, 'blyg_prompts: shown\n---\n' + BODY), 'one line added in the front matter, every other byte as it was');
  const calls = b.rig.calls();
  assert.deepEqual(calls.map(c => c.step), ['plan_edit', 'apply_edit', 'publish_edit']);
  for (const c of calls) {
    assert.ok(c.argv.includes('--no-mentions'), `${c.step}: nobody is told`);
    assert.equal(c.argv[c.argv.indexOf('--generated-note') + 1], 'The prompts are now shown.', `${c.step}: the program's own line`);
  }
  const rec = JSON.parse(fs.readFileSync(posts, 'utf8'))[`/b/${ID_A}`];
  assert.equal(rec.version, 3, 'the site makes no new version for a change of only the prompts, so the record keeps its number');
  assert.equal(rec.note_sha, P.sha(after), 'the plugin\'s own write: adding to the post later is not asked as an outside edit');
  assert.deepEqual(rec.thread_ids, ['t1']);
  assert.equal(git(b.rig.top, 'status', '--porcelain', '--', '.', ':(exclude)_notes/agent.md').trim(), '');
  // repeated by rid: answers, does nothing twice
  assert.equal((await b.send('prompts-edit', { rid: rid(1), id: ID_A, prompts: 'shown' })).json.repeated, true);
  assert.equal(b.rig.calls().length, 3);
});

test('prompts-edit: hiding again says "hidden"; the other edit routes keep their own commands (no --no-mentions for a words edit)', async t => {
  const b = await boot(); t.after(b.stop);
  const r = await b.send('prompts-edit', { rid: rid(2), id: ID_C, prompts: 'locked' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  await done(b, rid(2));
  assert.match(b.read('shown.md'), /^blyg_prompts: locked$/m);
  assert.equal(b.rig.calls()[0].argv[b.rig.calls()[0].argv.indexOf('--generated-note') + 1], 'The prompts are now hidden.');
  // a words edit of the plain post is not quiet: its commands are as the owner set them
  const open = (await b.send('post', { id: ID_B })).json;
  await b.send('edit', { rid: rid(3), id: ID_B, hash: open.hash, body: 'A plain short post, fixed.\n' });
  await done(b, rid(3));
  assert.ok(!b.rig.calls().slice(3).some(c => c.argv.includes('--no-mentions')));
});

test('prompts-edit refusals: unchanged, no agent passage to show, bad value, unknown post, edited by hand; nothing written, nothing queued', async t => {
  const b = await boot(); t.after(b.stop);
  const refused = async (n, body, status, error) => { const r = await b.send('prompts-edit', { rid: rid(n), ...body }); assert.deepEqual([r.status, r.json.error], [status, error], JSON.stringify(r.json)); return r.json; };
  await refused(10, { id: ID_A, prompts: 'locked' }, 409, 'unchanged');
  assert.match((await refused(11, { id: ID_C, prompts: 'shown' }, 409, 'unchanged')).say, /already shown/);
  assert.match((await refused(12, { id: ID_B, prompts: 'shown' }, 409, 'no-agent')).say, /no agent passage/);
  await refused(13, { id: ID_A, prompts: 'public' }, 400, 'prompts must be one of locked, shown');
  await refused(14, { id: '0000000000000000000000000z', prompts: 'shown' }, 404, 'not-found');
  // edited by hand since the last commit: the existing refusal of an edit from the Hub
  fs.appendFileSync(path.join(b.rig.folder, 'agent.md'), 'A hand-written line.\n');
  assert.match((await refused(15, { id: ID_A, prompts: 'shown' }, 409, 'uncommitted')).say, /not committed/);
  assert.equal(b.rig.calls().length, 0, 'no step ran');
  assert.equal(b.q.view().entries.length, 0, 'nothing queued');
});

test('prompts-edit: a note the plugin did not last write (its record\'s note_sha) is refused when its turn comes, and not rewritten', async t => {
  const b = await boot(); t.after(b.stop);
  const posts = path.join(path.dirname(b.runFile), 'blyg-publish-posts.json');
  fs.writeFileSync(posts, JSON.stringify({ [`/b/${ID_A}`]: { version: 1, note_rel: '_notes/agent.md', note_sha: 'b'.repeat(64), slug: 'agent', blyg_id: ID_A, snapshot: { threads: [] }, thread_ids: [], points: {}, at: '2026-12-05T00:00:00Z' } }));
  const before = b.read('agent.md');
  await b.send('prompts-edit', { rid: rid(20), id: ID_A, prompts: 'shown' });
  await until(async () => ['failed', 'cancelled'].includes((await b.send('status', { rids: [rid(20)] })).json.replies[0].state), 'refused at its turn');
  const v = (await b.send('status', { rids: [rid(20)] })).json.replies[0];
  assert.match(String(v.say), /changed outside the plugin|did not finish|Not published|computer/i);
  assert.equal(b.read('agent.md'), before, 'the note is as it was');
  assert.equal(b.rig.calls().length, 0);
});

test('prompts-edit: a model is never asked to describe it (its line is the fixed one, whatever a model would say)', async t => {
  let asked = 0;
  const b = await boot({ pubExtra: { askChangelog: async () => { asked++; return { ok: true, text: 'Reworded the sentence about the lamp.' }; } } }); t.after(b.stop);
  await b.send('prompts-edit', { rid: rid(40), id: ID_A, prompts: 'shown' });
  await done(b, rid(40));
  assert.equal(asked, 0);
  assert.equal(b.rig.calls()[0].argv[b.rig.calls()[0].argv.indexOf('--generated-note') + 1], 'The prompts are now shown.');
});

test('prompts-edit through the run: the changed note is what the run publishes (changelog, and the queue refuses a stale hash)', async t => {
  const b = await boot(); t.after(b.stop);
  const r = await b.send('prompts-edit', { rid: rid(30), id: ID_A, prompts: 'shown' });
  assert.equal(r.status, 200);
  const e = b.q.record.entries.find(x => x.source === 'note');
  assert.deepEqual([e.note.change, e.note.prompts, e.note.changelog], ['prompts', 'shown', 'The prompts are now shown.']);
  await done(b, rid(30));
});

test('the queue: a waiting reply\'s choice changes in place (keeps its place); a running or finished one, a note entry and a bad value are refused', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const gap = { id: 'g0', kind: 'ask', agent: 'claude', instruction: 'say it', mode: 'filled-by-agent', text: 'Said by the agent.' };
  const pg = (n, id) => ({ url: `https://news.example.test/p${n}`, title: `Page ${n}`, threads: [{ id, quote: 'q', msgs: [mine(`Mine ${n}. /tk(say it)`, { ts: `${id}1`, channel: 'drawer', gaps: [gap] })] }] });
  const one = pg(1, 'f'), two = pg(2, 'g');
  const store = new Map([one, two].map(p => [p.url, p]));
  const EDIT = Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '{changelog}']]));
  const home = { ...rig.home, confirm: 'never', plan_guard: ['--only-note'], commands: { ...rig.home.commands, ...EDIT } };
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }), readPage: u => store.get(u), savePage: p => store.set(p.url, p), onMove: (r, f) => { if (q) q.onMove(r, f); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: u => store.get(u), confirmNow: () => 'never', log: () => {}, broadcast: () => {}, fillCheckMs: 20 });
  t.after(() => q.stop());
  const press = (p, th, extra = {}) => q.press({ page: store.get(p.url), threadId: th, scope: 'one', shown: 'never', by: 'hub-link', ...extra });
  rig.control({ apply: 'hold' });
  const first = await press(one, 'f', { prompts: 'locked' });
  await until(() => q.view().entries.find(e => e.id === first.queued.id).state === 'running', 'first running');
  const second = await press(two, 'g', { prompts: 'locked' });
  assert.equal(q.view().entries.find(e => e.id === second.queued.id).state, 'queued');
  assert.deepEqual(q.setPrompts({ entry: second.queued.id, prompts: 'shown' }), { ok: true });
  assert.equal(q.record.entries.find(e => e.id === second.queued.id).args.prompts, 'shown');
  assert.equal(q.view().entries.find(e => e.id === second.queued.id).state, 'queued', 'still waiting, same place');
  assert.equal(q.setPrompts({ entry: first.queued.id, prompts: 'shown' }).status, 409, 'running: refused');
  assert.equal(q.setPrompts({ entry: second.queued.id, prompts: 'open' }).status, 400);
  assert.equal(q.setPrompts({ entry: 'nope', prompts: 'shown' }).status, 404);
  rig.control({});
  await until(() => q.view().entries.every(e => e.state === 'published'), 'both published', 20000);
  const notes = fs.readdirSync(rig.folder).map(n => fs.readFileSync(path.join(rig.folder, n), 'utf8'));
  assert.ok(notes.some(n => /Mine 2\./.test(n) && /^blyg_prompts: shown$/m.test(n)), 'what was published follows the changed choice');
  assert.ok(notes.some(n => /Mine 1\./.test(n) && /^blyg_prompts: locked$/m.test(n)));
  assert.equal(q.setPrompts({ entry: second.queued.id, prompts: 'locked' }).status, 409, 'live: refused');
});

// ---- the `prompts` route, with stand-ins for the companion ----
async function linkWith({ setEntryPrompts, entryState = 'queued' } = {}) {
  const URL_X = 'https://blyg.example.com/t/x/', ORIGIN = 'https://blyg.example.com/';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-hubprompts-'));
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'one-click' });
  L.writeLinkKey(dir, key);
  const page = { url: URL_X, threads: [] };
  const state = { presses: [], entries: [], set: [] };
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000,
    bind: async () => ({ verdict: 'verified', url: URL_X, origin: ORIGIN, id: 'x', version: 1 }),
    fileReply: ({ comment }) => { const id = `t${page.threads.length + 1}`; const ts = `2026-11-26T10:00:0${page.threads.length}.000Z`;
      page.threads.push({ id, via: 'hub-link', msgs: [{ ts, author: 'owner', provenance: 'owner-typed', channel: 'hub-link', text: comment }] }); return { url: URL_X, thread_id: id, ts }; },
    press: async a => { state.presses.push(a); const id = `e${state.presses.length}`; state.entries.push({ id, state: entryState, page_url: URL_X, thread_id: a.thread_id }); return { ok: true, queued: { id } }; },
    setEntryPrompts: setEntryPrompts ? a => { state.set.push(a); return setEntryPrompts(a); } : undefined,
    cancel: () => ({ ok: true }), queue: () => ({ entries: state.entries, run: null }), readPage: () => page });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const send = async (route, obj) => {
    const body = JSON.stringify(obj);
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/hub-link/${route}`, { method: 'POST', body, headers: { 'content-type': 'application/json', ...L.signedHeaders(key, `/hub-link/${route}`, body) } });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  const reply = (r, extra = {}) => send('reply', { rid: r, post: { page: URL_X, origin: ORIGIN, id: 'x' }, quote: 'a passage of words here', comment: 'Mine.\n/tk-codex say it in one line', intent: 'draft', ...extra });
  return { send, reply, state, page, close: () => new Promise(res => srv.close(res)) };
}

test('prompts route: a saved draft takes the choice into its record and says it back; shown needs an agent passage; a bad value is refused', async () => {
  const k = await linkWith();
  try {
    const f = await k.reply('rid-pr-0000001', { prompts: 'locked' });
    assert.deepEqual([f.json.state, f.json.prompts], ['saved', 'locked']);
    const r = await k.send('prompts', { rid: 'rid-pr-0000001', prompts: 'shown' });
    assert.deepEqual([r.status, r.json.state, r.json.prompts], [200, 'saved', 'shown']);
    assert.equal((await k.send('status', { rids: ['rid-pr-0000001'] })).json.replies[0].prompts, 'shown');
    await k.send('publish', { rid: 'rid-pr-0000001' });
    assert.equal(k.state.presses[0].prompts, 'shown', 'what is pressed is what the record has');
    assert.equal((await k.send('prompts', { rid: 'rid-pr-0000001', prompts: 'open' })).status, 400);
    assert.equal((await k.send('prompts', { rid: 'rid-pr-nope-0001', prompts: 'shown' })).status, 404);
    await k.reply('rid-pr-0000002', { comment: 'Plain words only.' });
    const plain = await k.send('prompts', { rid: 'rid-pr-0000002', prompts: 'shown' });
    assert.deepEqual([plain.status, plain.json.error], [400, L.PROMPTS_NEED_AGENT_SAY]);
  } finally { await k.close(); }
});

test('prompts route: a pressed reply still waiting has its queue entry changed (and its record); one the queue will not change is refused, the record untouched', async () => {
  const k = await linkWith({ setEntryPrompts: () => ({ ok: true }) });
  try {
    await k.reply('rid-pr-0000010', { prompts: 'locked', intent: 'publish' });
    assert.equal(k.state.presses[0].prompts, 'locked');
    const r = await k.send('prompts', { rid: 'rid-pr-0000010', prompts: 'shown' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(k.state.set, [{ entry: 'e1', prompts: 'shown' }]);
    assert.equal(r.json.prompts, 'shown');
  } finally { await k.close(); }
  const k2 = await linkWith({ setEntryPrompts: () => ({ ok: false, status: 409 }) });
  try {
    await k2.reply('rid-pr-0000011', { prompts: 'locked', intent: 'publish' });
    const r = await k2.send('prompts', { rid: 'rid-pr-0000011', prompts: 'shown' });
    assert.deepEqual([r.status, r.json.error], [409, 'not-changeable']);
    assert.equal(r.json.prompts, 'locked', 'the record keeps what is being published');
  } finally { await k2.close(); }
});

test('withPrompts: the line is set in place or added at the end of the front matter; every other byte (CRLF included) is kept; a bad choice or a note with no front matter is refused', () => {
  const t = `---\ncreated: 2026-12-05\nblyg: true\nblyg_prompts: locked\ntitle: "T"\n---\nBody\n`;
  assert.equal(P.withPrompts(t, 'shown').text, t.replace('locked', 'shown'));
  const none = `---\nblyg: true\n---\nBody\n`;
  assert.equal(P.withPrompts(none, 'shown').text, `---\nblyg: true\nblyg_prompts: shown\n---\nBody\n`);
  assert.equal(P.withPrompts(none.replace(/\n/g, '\r\n'), 'shown').text, `---\r\nblyg: true\r\nblyg_prompts: shown\r\n---\r\nBody\r\n`);
  assert.equal(P.withPrompts(none, 'public').ok, false);
  assert.equal(P.withPrompts('no front matter', 'shown').ok, false);
  assert.equal(P.promptsChangelog('shown'), 'The prompts are now shown.'); assert.equal(P.promptsChangelog('locked'), 'The prompts are now hidden.');
});
