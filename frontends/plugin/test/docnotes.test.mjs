// docnotes.test.mjs — "my notes" on a paper or a book (extension/docnotes.js): the one named state and its refused moves, the words, and the model's
// reading of the companion's answers (POST /doc-notes). The companion is a stub; invented data only.
//
//   node --test test/docnotes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const N = createRequire(import.meta.url)('../extension/docnotes.js');
const NOTES = { available: true, kind: 'pdf', title: 'Notes on An Invented Paper', add: 'off', exists: false, file: '', entries: 0, pending: 0, refused: 0 };
const answer = notes => ({ ok: true, status: 200, data: { notes } });
// a stub companion: remembers the add choice and the title like the real one, and logs each body
function stub(start = NOTES) {
  const log = []; let notes = { ...start };
  const call = async body => {
    log.push(body);
    if (body.add !== undefined) notes = { ...notes, add: body.add };
    if (body.title !== undefined) notes = { ...notes, title: body.title };
    return answer(notes);
  };
  return { call, log, set: n => { notes = { ...notes, ...n }; } };
}
const make = (o, kind = 'pdf') => N.create({ kind, call: o.call, wait: async () => {} });

test('the states are one list and moveTo refuses an illegal move and an unknown state', () => {
  assert.deepEqual(N.STATES, ['idle', 'loading', 'ready', 'renaming', 'saving', 'unavailable', 'failed']);
  const m = { state: 'idle' };
  assert.throws(() => N.moveTo(m, 'ready'), /illegal notes move: idle -> ready/);
  assert.throws(() => N.moveTo(m, 'nonsense'), /unknown notes state/);
  N.moveTo(m, 'loading'); N.moveTo(m, 'ready'); N.moveTo(m, 'renaming');
  assert.equal(m.state, 'renaming');
  assert.throws(() => N.moveTo(m, 'failed'), /illegal/);
  for (const [from, tos] of Object.entries(N.MOVES)) for (const to of tos) assert.ok(N.STATES.includes(from) && N.STATES.includes(to));
});

test('counts and sentences in words', () => {
  assert.deepEqual([0, 1, 2, 13, 20, 42, 99, 100].map(N.words), ['no', 'one', 'two', 'thirteen', 'twenty', 'forty-two', 'ninety-nine', '100']);
  assert.equal(N.entriesText(0), 'no entries yet');
  assert.equal(N.entriesText(1), 'one entry');
  assert.equal(N.entriesText(3), 'three entries');
  assert.equal(N.pendingText(0), '');
  assert.match(N.pendingText(1), /^One comment is waiting to be added to the notes/);
  assert.match(N.pendingText(2), /^Two comments are waiting/);
  assert.equal(N.refusedText(0), '');
  assert.equal(N.refusedText(1, 'a comment addressed to an agent, or not typed by you, is not added to your notes.'), 'One comment was not added to the notes: a comment addressed to an agent, or not typed by you, is not added to your notes.');
  assert.match(N.refusedText(3), /^Three comments were not added to the notes\.$/);
  assert.equal(N.tickLabel('pdf'), 'Add to my notes on this paper');
  assert.equal(N.tickLabel('book'), 'Add to my notes on this book');
  assert.match(N.AGENT_HINT, /agents.*not added/);
});

test('an ordinary page (no kind) asks nothing and shows nothing', async () => {
  const s = stub(); const m = make(s, 'article');
  await m.load();
  assert.equal(m.state, 'idle'); assert.equal(m.shown, false); assert.deepEqual(s.log, []);
});

test('load: the companion says available -> the tick is shown and its state is the companion\'s add; "not a book or paper" and not-owner -> unavailable, not failed', async () => {
  const s = stub(); const m = make(s);
  await m.load();
  assert.equal(m.state, 'ready'); assert.equal(m.shown, true); assert.equal(m.on, false);
  assert.deepEqual(s.log, [{}]);
  s.set({ add: 'on' });
  await m.load();
  assert.equal(m.on, true, 'what the phone page set is what the tick shows');
  for (const r of [{ ok: false, status: 404, error: 'not a saved book or paper' }, { ok: false, status: 403, error: 'owner only' }, answer({ available: false })]) {
    const u = make({ call: async () => r }); await u.load();
    assert.equal(u.state, 'unavailable'); assert.equal(u.shown, false);
  }
  const f = make({ call: async () => ({ ok: false, error: 'the companion did not answer' }) }); await f.load();
  assert.equal(f.state, 'failed'); assert.equal(f.shown, false);
  const t = make({ call: async () => { throw new Error('boom'); } }); await t.load();
  assert.equal(t.state, 'failed'); assert.equal(t.model.error, 'boom');
});

test('the tick calls /doc-notes with add and holds nothing of its own', async () => {
  const s = stub(); const m = make(s);
  await m.load();
  await m.setAdd(true);
  assert.deepEqual(s.log.at(-1), { add: 'on' }); assert.equal(m.on, true); assert.equal(m.state, 'ready');
  await m.setAdd(false);
  assert.deepEqual(s.log.at(-1), { add: 'off' }); assert.equal(m.on, false);
  // before the companion has answered nothing is changed: no second copy of the choice
  const idle = make(stub()); await idle.setAdd(true);
  assert.equal(idle.state, 'idle'); assert.equal(idle.on, false);
});

test('a comment goes into the notes only when the tick is on and the comment is for nobody', async () => {
  const s = stub({ ...NOTES, add: 'on' }); const m = make(s);
  assert.equal(m.wants('none'), false, 'nothing known yet');
  await m.load();
  assert.equal(m.wants('none'), true);
  for (const r of ['claude', 'codex', 'all']) assert.equal(m.wants(r), false, 'to an agent: never');
  await m.setAdd(false);
  assert.equal(m.wants('none'), false);
});

test('rename: the title is typed in the line, saved over /doc-notes with title, or left as it was', async () => {
  const s = stub(); const m = make(s);
  await m.load();
  m.startRename();
  assert.equal(m.state, 'renaming'); assert.equal(m.model.draft, NOTES.title);
  m.cancelRename();
  assert.equal(m.state, 'ready'); assert.deepEqual(s.log, [{}], 'nothing sent');
  m.startRename(); m.model.draft = '  My reading notes ';
  await m.rename();
  assert.deepEqual(s.log.at(-1), { title: 'My reading notes' }); assert.equal(m.notes.title, 'My reading notes'); assert.equal(m.state, 'ready');
  m.startRename(); m.model.draft = '   ';
  await m.rename();
  assert.equal(s.log.length, 2, 'an empty title is not sent');
  // a title the companion refuses: the old notes stay, with its sentence
  const r = make({ call: async b => (b.title ? { ok: false, status: 400, error: 'that title is not allowed' } : answer(NOTES)) });
  await r.load(); r.startRename(); await r.rename('x');
  assert.equal(r.state, 'failed'); assert.equal(r.model.error, 'that title is not allowed'); assert.equal(r.notes.title, NOTES.title);
});

test('settle asks again until the entry shows, a few times at most, and stops at a refusal', async () => {
  const s = stub({ ...NOTES, add: 'on' }); const m = make(s);
  await m.load();
  let asks = 0;
  const late = N.create({ kind: 'pdf', wait: async () => {}, call: async () => { asks++; return answer({ ...NOTES, add: 'on', entries: asks >= 3 ? 1 : 0 }); } });
  await late.settle(1);
  assert.equal(asks, 3); assert.equal(late.notes.entries, 1);
  asks = 0;
  const never = N.create({ kind: 'pdf', wait: async () => {}, call: async () => { asks++; return answer({ ...NOTES, add: 'on', entries: 0 }); } });
  await never.settle(1);
  assert.equal(asks, 4, 'bounded');
  asks = 0;
  const refused = N.create({ kind: 'pdf', wait: async () => {}, call: async () => { asks++; return answer({ ...NOTES, add: 'on', entries: 0, refused: 1 }); } });
  await refused.settle(1);
  assert.equal(asks, 1, 'a refusal is an answer');
});

test('recheck: a document with no record yet becomes available after its first comment', async () => {
  let saved = false;
  const m = make({ call: async () => (saved ? answer(NOTES) : { ok: false, status: 404, error: 'not a saved book or paper' }) });
  await m.load(); assert.equal(m.state, 'unavailable');
  saved = true;
  await m.recheck(); assert.equal(m.state, 'ready'); assert.equal(m.shown, true);
});
