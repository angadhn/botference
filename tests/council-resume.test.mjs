// The replay cursor on the server, in process: no listening server, no CLIs.
// A cursor older than what a chat's history still holds cannot be topped up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

async function council(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'council-resume-'));
  const saved = { ...process.env };
  Object.assign(process.env, { COUNCIL_NO_LISTEN: '1', BOTFERENCE_PROJECT_ROOT: root, COUNCIL_PASSWORD: 'resume-test' });
  t.after(() => {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return import(`../frontends/council/server.mjs?resume=${encodeURIComponent(root)}`);
}

test('history trimmed past a cursor: no top-up, the page is sent everything; a recent cursor still tops up', async t => {
  const { Bridge } = await council(t);
  const b = new Bridge();
  b.broadcast({ type: 'status', title: 'Trim test', claude_model: 'model-a', claude_pct: 3 });
  for (let i = 0; i < 4200; i++) b.broadcast({ type: 'room', speaker: i % 2 ? 'claude' : 'codex', text: `line ${i}` });
  b.broadcast({ type: 'status', claude_pct: 9 });
  assert.equal(b.history.length, 4000, 'history is capped');
  const epoch = b.epoch();
  assert.equal(b.canDelta({ epoch, after: 50 }), false, 'what the page lacks is no longer held');
  assert.equal(b.canDelta({ epoch, after: b.trimmedThrough }), true, 'the oldest cursor still covered');
  assert.equal(b.canDelta({ epoch, after: b.seq - 3 }), true);
  assert.deepEqual(b.historyAfter(b.seq - 3).map(e => e.seq), [b.seq - 2, b.seq - 1, b.seq]);
  assert.equal(b.canDelta({ epoch: epoch + 'x', after: b.seq }), false, 'another epoch');
  assert.equal(b.canDelta({ epoch, after: b.seq + 1 }), false, 'a cursor from the future');
  // the status a top-up will carry: merged, the trimmed first one included
  assert.deepEqual({ ...b.pinnedStatus }, { type: 'status', title: 'Trim test', claude_model: 'model-a', claude_pct: 9 });
  assert.equal(b.pinnedStatus.seq, undefined);
});
