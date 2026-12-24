import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRoute, routeNote, ROUTES, ROUTE_PROMPT } from '../frontends/shared/note-route.mjs';
import { runCleanup } from '../frontends/shared/dictation-cleanup.mjs';

test('a reply is a route only when it is exactly one route word', () => {
  for (const r of ROUTES) assert.equal(parseRoute(` ${r.toUpperCase()}.\n`), r);
  for (const bad of ['', 'gemini', 'codex and claude', 'send to codex', '123codex', null]) assert.equal(parseRoute(bad), null);
});

test('routeNote reports the route and the model that chose it', async () => {
  const seen = [];
  const run = async (text, opts) => { seen.push([text, opts.prompt]); return { text: 'codex\n', model: 'haiku' }; };
  assert.deepEqual(await routeNote('  check the sums  ', { run }), { to: 'codex', model: 'haiku' });
  assert.deepEqual(seen, [['check the sums', ROUTE_PROMPT]]);
});

test('no message, or no model, is no route', async () => {
  let calls = 0;
  assert.deepEqual(await routeNote('   ', { run: async () => { calls++; } }), { to: null, model: null });
  assert.equal(calls, 0);
  assert.deepEqual(await routeNote('hi', { run: async () => { throw new Error('down'); } }), { to: null, model: null });
});

test('a quota message instead of a name falls through to Luna', async () => {
  const run = (text, opts) => runCleanup(text, { ...opts,
    haiku: async () => 'Usage limit reached', codex: async () => 'claude' });
  assert.deepEqual(await routeNote('please check this paragraph', { run }),
    { to: 'claude', model: 'codex-luna' });
});

test('the model switch hands the custom prompt to Haiku, then to Luna when Haiku fails', async () => {
  const got = [];
  const haiku = async (t, o) => { got.push(['haiku', o.prompt]); throw new Error('out of quota'); };
  const codex = async (t, o) => { got.push(['luna', o.prompt]); return 'all'; };
  assert.deepEqual(await runCleanup('x', { prompt: 'P', haiku, codex }), { text: 'all', model: 'codex-luna' });
  assert.deepEqual(got, [['haiku', 'P'], ['luna', 'P']]);
});
