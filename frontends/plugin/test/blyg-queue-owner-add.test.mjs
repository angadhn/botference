// blyg-queue-owner-add.test.mjs — the DRAWER's version of blyg-queue-add-pending (INCIDENT 3) (2026-12-07): a reply meant as an ADDITION to the owner's earlier post, pressed from the Hub while
// that post was being published (or had failed and waited for the owner), went out as a separate NEW post, because the plugin's answer to
// "what can this be added to" was none mid-run. Now: the earlier post is the one named by the run (earlierPublicOrPending), the addition is
// queued behind its run, made when that run ends, and never becomes a new post; a failed run keeps it waiting with the pause.
//
//   node --test test/blyg-queue-owner-add.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as R from '../blyg-run.mjs';
import * as Q from '../blyg-queue.mjs';
import * as L from '../hub-link.mjs';
import { makeRig, until, sleep, mine, FAKE } from './blyg-rig.mjs';

const EDIT = rig => Object.fromEntries(['plan_edit', 'apply_edit', 'publish_edit'].map(k => [k, [process.execPath, FAKE, rig.log, rig.ctl, k, '{note}', '{changelog}']]));
const pageOf = (n, threads) => ({ url: `https://news.example.test/p${n}`, title: `Page ${n}`, threads });
const typed = (id, text) => ({ id, quote: `A passage ${id}.`, msgs: [mine(text, { ts: `${id}-1`, channel: 'hub-link' })] });
const notes = rig => fs.readdirSync(rig.folder).filter(f => /\.md$/.test(f)).map(f => fs.readFileSync(path.join(rig.folder, f), 'utf8'));

function boot(rig, pages) {
  const home = { ...rig.home, confirm: 'never', plan_guard: ['--only-note'], commands: { ...rig.home.commands, ...EDIT(rig) } };
  const store = new Map(pages.map(p => [p.url, p]));
  let q = null;
  const pub = R.createPublisher({ file: path.join(rig.out, 'run.json'), broadcast: () => {}, readConfig: () => ({ blyg_home: home }),
    readPage: url => store.get(url), savePage: p => store.set(p.url, p), onMove: (run, from) => { if (q) q.onMove(run, from); } });
  q = Q.createQueue({ file: path.join(rig.out, 'queue.json'), publisher: pub, readPage: url => store.get(url), confirmNow: () => 'never', log: () => {},
    broadcast: () => {}, fillCheckMs: 20, verifyCheckMs: 10, verifyBackoffMs: [] });
  // what the server does: the Hub's question, with the page "busy" while a publish of it is queued, running, or failed and waiting for the owner
  const busy = url => q.view().entries.some(x => (Q.OPEN_STATES.includes(x.state) || (x.state === 'failed' && x.paused_by)) && x.page_url === url);
  const earlier = (url, threadId) => pub.earlierPublicOrPending({ page: store.get(url), threadId, busy: busy(url) });
  // a Hub press as pressRecord makes it: the question first, then the press (an addition when the answer names a post)
  const ownerPress = (url, threadId, by = 'owner') => {
    const o = pub.earlierOf({ page: store.get(url), threadId, busy: busy(url) });
    const add = o.earlier ? { join: 'add', post: o.earlier.post, postVersion: String(o.earlier.version) } : {};
    return q.press({ page: store.get(url), threadId, scope: 'one', shown: 'never', by, ...add }).then(r => ({ ...r, asked: o.earlier }));
  };
  const hubPress = (url, threadId) => {
    const e = earlier(url, threadId);
    const add = e && e.post ? { join: 'add', post: e.post, postVersion: String(e.version) } : {};
    return q.press({ page: store.get(url), threadId, scope: 'one', shown: 'never', by: 'hub-link', ...add }).then(r => ({ ...r, asked: e }));
  };
  const linkView = (entryId, run) => L.linkStateOf({ step: 'pressed', entry_id: entryId, page_url: pages[0].url, thread_id: 'x' }, store.get(pages[0].url), { state: q.view().state, entries: q.view().entries, run });
  return { pub, q, store, earlier, hubPress, ownerPress, linkView, entries: () => q.view().entries, stateOf: id => q.view().entries.find(e => e.id === id).state };
}


test('the DRAWER: the page\'s first post is being published; a second comment pressed now is offered that post (pending), queued as an addition, and made when its run ends', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, the first.'), typed('c', 'Charlie, the second.')]);
  const b = boot(rig, [pg]); t.after(() => b.q.stop());
  assert.equal(b.pub.earlierOf({ page: b.store.get(pg.url), threadId: 'c', busy: false }).earlier, null, 'nothing yet, and not busy: no choice');
  rig.control({ apply: 'hold' });
  await b.ownerPress(pg.url, 'a');
  await until(() => b.pub.book.mode === 'applying', 'the first post is being published');
  const second = await b.ownerPress(pg.url, 'c');
  assert.ok(second.asked && second.asked.pending === true && second.asked.post, 'offered the post being published, marked pending');
  const entry = b.q.record.entries.find(x => x.id === second.queued.id);
  assert.deepEqual([entry.pressed_by, entry.args.join, entry.kind], ['owner', 'add', 'edit']);
  rig.control({});
  await until(() => b.stateOf(second.queued.id) === 'published', 'the addition made', 20000);
  const all = notes(rig);
  assert.equal(all.length, 1, 'one post, never a second');
  assert.ok(all[0].includes('Alpha, the first.') && all[0].includes('Charlie, the second.'));
});

test('the DRAWER: the first post FAILS while the addition waits: the addition stops for the owner and says so (needs your look), never a new post', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, the first.'), typed('c', 'Charlie, the second.')]);
  const b = boot(rig, [pg]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold', publish: 'fail' });
  await b.ownerPress(pg.url, 'a');
  await until(() => b.pub.book.mode === 'applying', 'applying');
  const second = await b.ownerPress(pg.url, 'c');
  rig.control({ publish: 'fail' });
  await until(() => b.q.view().state === 'paused_for_run', 'paused on the first post');
  await sleep(150);
  const st = b.q.view().entries.find(e => e.id === second.queued.id);
  assert.notEqual(st.state, 'running');
  assert.notEqual(st.state, 'published');
  assert.equal(notes(rig).length, 1, 'no second post was started');
  assert.deepEqual([st.state, st.why], ['needs_look', 'earlier-failed'], 'it stops for the owner, with its reason: ' + st.state);
});

test('the DRAWER: an addition whose post is not there when its turn comes FAILS with a sentence (nothing published), never becomes another post', async t => {
  const rig = makeRig({ confirm: 'never' }); t.after(rig.done);
  const pg = pageOf(1, [typed('a', 'Alpha, the first.'), typed('c', 'Charlie, the second.')]);
  const b = boot(rig, [pg]); t.after(() => b.q.stop());
  rig.control({ apply: 'hold' });
  await b.ownerPress(pg.url, 'a');
  await until(() => b.pub.book.mode === 'applying', 'applying');
  const r = await b.q.press({ page: b.store.get(pg.url), threadId: 'c', scope: 'one', shown: 'never', by: 'owner', join: 'add', post: 'no-such-post', postVersion: '1' });
  assert.ok(r.queued);
  rig.control({});
  await until(() => b.stateOf(r.queued.id) === 'failed', 'stopped', 20000);
  const e = b.q.view().entries.find(x => x.id === r.queued.id);
  assert.equal(e.failure.say, Q.CANNOT_ADD_SAY);
  assert.ok(/is not there to add to/.test(CFGLINE(e)));
  await until(() => b.pub.book.mode === 'published', 'the first post finished');
  assert.equal(notes(rig).length, 1, 'only the first post exists');
});
function CFGLINE(e) { return e.failure.say; }
