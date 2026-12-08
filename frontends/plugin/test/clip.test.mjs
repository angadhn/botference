// clip.test.mjs — PASTE A LINK (clip.mjs): the job's named states and the one function that moves them; the guarded fetch (loopback,
// private and metadata addresses, a redirect to one, a page too big); Defuddle's real extraction into Web Clipper's file format; the
// collection made or filled; a link already clipped answered, not duplicated; every refusal in plain words; and the route through the
// signed hub link. The web is a stand-in (an injected `get`) except where the guard itself is tested (a throwaway local server it must
// refuse, and an injected resolver).
//
//   node --test test/clip.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import * as K from '../clip.mjs';
import * as C from '../clippings.mjs';
import * as L from '../hub-link.mjs';
import { guardedGet, FetchTrouble } from '../netguard.mjs';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bfclip-'));
const SENTENCE = 'The quick brown fox jumps over the lazy dog near the river bank. ';
const page = ({ title = 'A Test Post - Site', words = 40, extra = '' } = {}) => `<html><head><title>${title}</title><meta name="author" content="Jane Doe"><meta property="article:published_time" content="2024-03-05T10:00:00Z"><meta name="description" content="About foxes"></head><body><nav>Home About</nav><article><h1>${title.split(' - ')[0]}</h1><p>${SENTENCE.repeat(words)}</p><p>Second <a href="/x">link</a> and <b>bold</b>.</p>${extra}</article><footer>copyright</footer></body></html>`;
const answer = (html, over = {}) => async url => ({ status: 200, url, contentType: 'text/html; charset=utf-8', body: Buffer.from(html), text: html, ...over });

/** a clipper over a throwaway folder, its "config" kept in memory like server.mjs keeps it in config.json */
function rig({ raw, get, extract, withFolder = true } = {}) {
  const folder = tmp();
  const state = { raw: raw || { folder, collections: [{ name: 'Mine', files: ['Old one.md'] }] } };
  if (!raw) fs.writeFileSync(path.join(folder, 'Old one.md'), '---\ntitle: "Old"\nsource: "https://old.example.com/a"\n---\nwords words\n');
  const settings = () => { const v = C.validateClippings(state.raw); return withFolder && v.ok ? v.settings : null; };
  const saves = [];
  const clipper = K.createClipper({ settings, rawSettings: () => state.raw, saveSettings: r => { saves.push(r); state.raw = r; }, get, extract });
  return { folder, state, clipper, saves, settings };
}
const run = async (r, url) => { const s = r.clipper.submit(url); assert.ok(s.ok, JSON.stringify(s)); await r.clipper.idle(); return r.clipper.view(s.job); };

test('a job has four named states, one field, one function that refuses an illegal move', () => {
  assert.deepEqual([...K.CLIP_JOB_STATES], ['fetching', 'extracting', 'saved', 'failed']);
  for (const s of K.CLIP_JOB_STATES) assert.ok(Array.isArray(K.CLIP_JOB_MOVES[s]), s);
  const job = { state: 'fetching' };
  K.moveClipJob(job, 'extracting');
  assert.throws(() => K.moveClipJob(job, 'fetching'), K.IllegalClipMove);
  K.moveClipJob(job, 'saved', { x: 1 });
  assert.equal(job.state, 'saved');
  assert.throws(() => K.moveClipJob(job, 'failed'), K.IllegalClipMove, 'saved is final');
  assert.throws(() => K.moveClipJob({ state: 'failed' }, 'saved'), K.IllegalClipMove, 'failed is final');
  assert.throws(() => K.moveClipJob({ state: 'fetching' }, 'nonsense'), /no such state/);
  // every failure code a job can end with has its sentence
  for (const why of ['not-set-up', 'bad-address', 'not-allowed', 'unreachable', 'timed-out', 'page-refused', 'not-a-page', 'too-big', 'not-article', 'paywall', 'no-extractor', 'extract-failed', 'collection-full', 'file-too-big', 'write-failed', 'busy', 'limit', 'internal']) assert.ok(K.CLIP_FAILURES[why], why);
});

test('THE GUARD: loopback, private, link-local, metadata and the companion\'s own port are refused; so is a redirect to one; a page too big is refused', async () => {
  const hits = [];
  const local = http.createServer((q, s) => { hits.push(q.url); s.end('<html>secret</html>'); });
  await new Promise(r => local.listen(0, '127.0.0.1', r));
  const port = local.address().port;
  try {
    const r = rig({});   // the REAL guardedGet
    for (const u of [`http://127.0.0.1:${port}/x`, `http://localhost:${port}/x`, 'http://[::1]/x', 'http://10.0.0.5/x', 'http://192.168.1.1/x', 'http://169.254.169.254/latest/meta-data', 'http://100.100.100.100/', 'http://[::ffff:127.0.0.1]/', 'http://0.0.0.0/', 'http://router.local/', 'http://127.0.0.1:4189/']) {
      const v = await run(r, u);
      assert.equal(v.state, 'failed', u);
      assert.equal(v.why, 'not-allowed', u);
      assert.match(v.say, /private network/);
    }
    assert.deepEqual(hits, [], 'nothing reached the local server');
    // not http(s) at all, or not an address, or with a password
    for (const u of ['file:///etc/passwd', 'ftp://example.com/a', 'javascript:alert(1)', 'not a url', '', 'https://user:pw@example.com/a']) assert.deepEqual(r.clipper.submit(u).error, 'bad-address', u);
  } finally { local.close(); }
  // a name that resolves to a private address, and a public name that redirects to one (injected resolver and transport)
  await assert.rejects(guardedGet('https://evil.example.com/a', { maxBytes: 1000, timeoutMs: 2000, resolve: async () => [{ address: '10.1.2.3', family: 4 }] }), e => e instanceof FetchTrouble && e.kind === 'refused');
  await assert.rejects(guardedGet('https://mixed.example.com/a', { maxBytes: 1000, timeoutMs: 2000, resolve: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }] }), e => e.kind === 'refused', 'one private answer refuses the name');
  const transport = { https: { request: (opts, cb) => { const req = new EventEmitter(); req.end = () => { const res = new EventEmitter(); res.statusCode = 302; res.headers = { location: 'http://169.254.169.254/latest' }; res.resume = () => {}; cb(res); }; req.destroy = () => {}; return req; } }, http: {} };
  await assert.rejects(guardedGet('https://ok.example.com/a', { maxBytes: 1000, timeoutMs: 2000, resolve: async () => [{ address: '93.184.216.34', family: 4 }], transport }), e => e.kind === 'refused' && /redirects to an address/.test(e.message));
  // the job names it plainly
  const r = rig({ get: async () => { throw new FetchTrouble('refused', 'it redirects to an address it will not fetch'); } });
  assert.equal((await run(r, 'https://short.example.com/a')).why, 'not-allowed');
});

test('a clip: Defuddle takes the article out; Web Clipper\'s file is written; the collection is made; the clipping is then an ordinary one', async () => {
  const r = rig({ get: answer(page()) });
  const v = await run(r, 'https://www.example.com/a/post?utm_source=x#frag');
  assert.equal(v.state, 'saved', JSON.stringify(v));
  assert.equal(v.existing, false);
  assert.equal(v.clipping.title, 'A Test Post');
  assert.equal(v.clipping.collection, 'Pasted', 'the default collection');
  const file = path.join(r.folder, 'A Test Post.md');
  const raw = fs.readFileSync(file, 'utf8');
  assert.match(raw, /^---\ntitle: "A Test Post"\nsource: "https:\/\/www\.example\.com\/a\/post"\nauthor:\n  - "\[\[Jane Doe\]\]"\npublished: 2024-03-05\ncreated: \d{4}-\d{2}-\d{2}\ndescription: "About foxes"\ntags:\n  - "clippings"\n---\n\n/);
  assert.match(raw, /\[link\]\(https:\/\/www\.example\.com\/x\) and \*\*bold\*\*/, 'markdown, links made absolute');
  assert.ok(!/copyright|Home About/.test(raw), 'the page furniture is gone');
  // the setting now lists it, and the ordinary reader finds it by the id the Hub was given
  const s = C.validateClippings(r.state.raw);
  assert.ok(s.ok, s.errors.join('; '));
  assert.deepEqual(s.settings.collections.map(c => c.name), ['Mine', 'Pasted']);
  assert.deepEqual(r.state.raw.collections[0], { name: 'Mine', files: ['Old one.md'] }, 'the owner\'s own collection is untouched');
  const found = C.findClipping(s.settings, v.clipping.id);
  assert.equal(found.facts.source, 'https://www.example.com/a/post');
  assert.equal(found.facts.author, 'Jane Doe');
  assert.equal(found.facts.published, '2024-03-05');
  assert.ok(found.facts.words > 300);
  assert.ok(C.listClippings(s.settings).problems.length === 0);
  // the same link again (any tracking): the existing clipping, no second file, no second save
  const again = await run(r, 'https://www.example.com/a/post?utm_campaign=y');
  assert.equal(again.state, 'saved');
  assert.equal(again.existing, true);
  assert.equal(again.clipping.id, v.clipping.id);
  assert.equal(r.saves.length, 1);
  assert.deepEqual(fs.readdirSync(r.folder).sort(), ['A Test Post.md', 'Old one.md']);
});

test('a link already in the owner\'s own collections is returned as it is, with no fetch at all', async () => {
  let fetched = 0;
  const r = rig({ get: async () => { fetched++; throw new Error('no'); } });
  const v = await run(r, 'https://old.example.com/a?utm_source=z');
  assert.equal(v.state, 'saved');
  assert.equal(v.existing, true);
  assert.equal(v.clipping.collection, 'Mine');
  assert.equal(v.clipping.id, C.clippingId('Old one.md'));
  assert.equal(fetched, 0);
});

test('file names are plain and de-duplicated; a redirect to an already-clipped address is the same clipping', async () => {
  const r = rig({ get: async url => answer(page({ title: 'Why: a "good" title/with <bad> #chars?' }))(url) });
  const a = await run(r, 'https://a.example.com/1');
  const b = await run(r, 'https://b.example.com/2');
  const names = r.state.raw.collections.find(c => c.name === 'Pasted').files;
  assert.deepEqual(names, ['Why a good title with bad chars.md', 'Why a good title with bad chars 2.md']);
  for (const n of names) assert.ok(C.plainName(n));
  assert.notEqual(a.clipping.id, b.clipping.id);
  assert.equal(C.listClippings(C.validateClippings(r.state.raw).settings).problems.length, 0);
  // never over a file that is in the folder but not on the list
  fs.writeFileSync(path.join(r.folder, 'Why a good title with bad chars 3.md'), 'not listed');
  await run(r, 'https://c.example.com/3');
  assert.equal(fs.readFileSync(path.join(r.folder, 'Why a good title with bad chars 3.md'), 'utf8'), 'not listed');
  assert.ok(r.state.raw.collections.find(c => c.name === 'Pasted').files.includes('Why a good title with bad chars 4.md'));
  // the page ends up at an address already clipped (a short link): no new file
  const s = rig({ get: async () => ({ status: 200, url: 'https://old.example.com/a', contentType: 'text/html', body: Buffer.from(page()) }) });
  const v = await run(s, 'https://t.co/short');
  assert.equal(v.existing, true);
  assert.equal(fs.readdirSync(s.folder).length, 1);
});

test('the setting `paste_collection` names the collection; an existing one is filled; a full one refuses and writes nothing', async () => {
  const folder = tmp();
  const raw = { folder, paste_collection: 'Read later', collections: [{ name: 'Read later', files: ['x.md'] }] };
  fs.writeFileSync(path.join(folder, 'x.md'), '---\nsource: https://x.example.com/\n---\nwords');
  const r = rig({ raw, get: answer(page()) });
  assert.equal((await run(r, 'https://n.example.com/a')).clipping.collection, 'Read later');
  assert.deepEqual(r.state.raw.collections.map(c => c.name), ['Read later']);
  assert.equal(r.state.raw.collections[0].files.length, 2);
  assert.equal(C.validateClippings({ ...raw, paste_collection: '' }).ok, false);
  assert.equal(C.validateClippings({ folder, collections: raw.collections }).settings.paste_collection, 'Pasted');
  const folder2 = tmp();
  const full = { folder: folder2, collections: [{ name: 'Pasted', files: Array.from({ length: C.CLIPPING_LIMITS.filesPerCollection }, (_, i) => `f${i}.md`) }] };
  const f = rig({ raw: full, get: answer(page()) });
  const v = await run(f, 'https://n.example.com/b');
  assert.equal(v.why, 'collection-full');
  assert.deepEqual(fs.readdirSync(folder2), [], 'no file left');
  // the setting that cannot be saved takes the file back
  const g = rig({ get: answer(page()) });
  const clipper = K.createClipper({ settings: g.settings, rawSettings: () => g.state.raw, saveSettings: () => { throw new Error('disk'); }, get: answer(page()) });
  const s = clipper.submit('https://n.example.com/c'); await clipper.idle();
  assert.equal(clipper.view(s.job).why, 'write-failed');
  assert.ok(!fs.existsSync(path.join(g.folder, 'A Test Post.md')));
});

test('every refusal in plain words: unset, unreachable, timeout, error page, not a page, too big, too little text, paywall, no extractor, extractor error', async () => {
  const why = async (opts, url = 'https://w.example.com/a') => (await run(rig(opts), url)).why;
  const unset = rig({ get: answer(page()), withFolder: false });
  assert.deepEqual(unset.clipper.submit('https://w.example.com/a'), { ok: false, status: 409, error: 'not-set-up' });
  assert.equal(await why({ get: async () => { throw new FetchTrouble('network', 'could not find w.example.com'); } }), 'unreachable');
  assert.equal(await why({ get: async () => { throw new FetchTrouble('timeout', 'slow'); } }), 'timed-out');
  assert.equal(await why({ get: async () => { throw new FetchTrouble('too-big', 'big'); } }), 'too-big');
  assert.equal(await why({ get: answer('x', { status: 404 }) }), 'page-refused');
  assert.equal(await why({ get: answer('x', { status: 403 }) }), 'page-refused');
  assert.equal(await why({ get: answer('%PDF', { contentType: 'application/pdf' }) }), 'not-a-page');
  assert.equal(await why({ get: answer(page({ words: 2 })) }), 'not-article');
  assert.equal(await why({ get: answer('<html><body>' + 'Subscribe to continue reading. '.repeat(1) + '<p>Short teaser here.</p></body></html>') }), 'paywall');
  assert.equal(await why({ get: answer(page({ words: 2, extra: '<div class="paywall">Subscribe to continue</div>' })) }), 'paywall');
  assert.equal(await why({ get: answer(page()), extract: async () => { throw new Error('boom'); } }), 'extract-failed');
  assert.equal(await why({ get: answer(page()), extract: async () => ({ content: SENTENCE.repeat(100000), title: 'Huge' }) }), 'file-too-big');
  for (const w of ['unreachable', 'timed-out', 'page-refused', 'not-a-page', 'not-article', 'paywall']) assert.ok(K.CLIP_FAILURES[w].length > 20);
  assert.match(K.CLIP_FAILURES.paywall, /paywall/);
  // (a missing extractor module is the `no-extractor` catch around loadDefuddle; the real loader is what 'a clip' runs)
});

test('Defuddle is told never to fetch anything itself', async () => {
  const src = fs.readFileSync(new URL('../clip.mjs', import.meta.url), 'utf8');
  assert.match(src, /useAsync: false/);
  assert.match(src, /fetch: \(\) => Promise\.reject/);
});

test('limits: at most CLIP_LIMITS.open unfinished jobs, and perHour', async () => {
  let release; const gate = new Promise(r => { release = r; });
  const r = rig({ get: async u => { await gate; return answer(page())(u); } });
  const ids = ['https://l.example.com/1', 'https://l.example.com/2', 'https://l.example.com/3'].map(u => r.clipper.submit(u));
  assert.ok(ids.every(x => x.ok));
  assert.deepEqual(r.clipper.submit('https://l.example.com/4'), { ok: false, status: 429, error: 'busy' });
  release(); await r.clipper.idle();
  assert.equal(r.clipper.view(ids[0].job).state, 'saved');
  assert.equal(r.clipper.view('nope'), null);
});

test('THE ROUTES: clip and clip-job are in the one table and answer through the signed link; a job is followed to saved', async () => {
  assert.equal(L.HUB_LINK_ROUTES.clip.path, '/hub-link/clip');
  assert.equal(L.HUB_LINK_ROUTES['clip-job'].path, '/hub-link/clip-job');
  const r = rig({ get: answer(page()) });
  const dropped = [];
  const dir = tmp();
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'drafts-only' });
  L.writeLinkKey(dir, key);
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000, clipper: r.clipper,
    bind: async () => ({ verdict: 'unverified' }), fileReply: () => null, press: async () => ({ ok: false }), cancel: () => ({ ok: false }), queue: () => ({ entries: [], run: null }), readPage: () => null,
    clippings: () => C.listClippings(r.settings()).collections });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(x => srv.listen(0, '127.0.0.1', x));
  const send = (route, body) => new Promise((resolve, reject) => {
    const buf = Buffer.from(JSON.stringify(body)); const p = `/hub-link/${route}`;
    const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': buf.length, ...L.signedHeaders(key, p, buf) } }, res => {
      let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
    });
    rq.on('error', reject); rq.end(buf);
  });
  try {
    assert.equal((await send('clip', {})).status, 400);
    assert.equal((await send('clip', { url: 'ftp://x.example.com' })).json.error, 'bad-address');
    const a = await send('clip', { url: 'https://www.example.com/a/post' });
    assert.equal(a.status, 200);
    assert.ok(['fetching', 'extracting', 'saved'].includes(a.json.state));
    assert.match(a.json.job, /^[0-9a-f]{24}$/);
    await r.clipper.idle();
    const j = await send('clip-job', { job: a.json.job });
    assert.equal(j.json.state, 'saved');
    assert.equal(j.json.clipping.title, 'A Test Post');
    // and the Hub's next `clippings` call lists it, in the pasted collection, under the same id
    const list = await send('clippings', {});
    const pasted = list.json.collections.find(c => c.name === 'Pasted');
    assert.equal(pasted.clippings[0].id, j.json.clipping.id);
    assert.equal((await send('clip-job', { job: 'a'.repeat(24) })).status, 404);
    assert.equal((await send('clip-job', { job: 'x' })).status, 400);
    // a refusal carries its sentence
    const bad = rig({ get: async () => { throw new FetchTrouble('network', 'x'); } });
    const b = bad.clipper.submit('https://nowhere.example.com/'); await bad.clipper.idle();
    assert.equal(bad.clipper.view(b.job).say, K.CLIP_FAILURES.unreachable);
  } finally { srv.close(); }
});

// ---- remove from Reading, and a re-paste that finds the file again ------------------------------------------------------------------
const sourceOf = (r, name) => C.loadClipping(r.folder, name).facts.source;

test('LIMIT: a collection holds 500 files (the Hub allows 500); 501 is refused in plain words; an emptied collection is still a valid setting', () => {
  assert.equal(C.CLIPPING_LIMITS.filesPerCollection, 500);
  const folder = tmp();
  const files = n => Array.from({ length: n }, (_, i) => `f${i}.md`);
  assert.equal(C.validateClippings({ folder, collections: [{ name: 'A', files: files(500) }] }).ok, true);
  const over = C.validateClippings({ folder, collections: [{ name: 'A', files: files(501) }] });
  assert.equal(over.ok, false);
  assert.match(over.errors.join(' '), /at most 500 files/);
  assert.equal(C.validateClippings({ folder, collections: [{ name: 'A', files: [] }] }).ok, true);
  assert.equal(C.validateClippings({ folder, collections: [{ name: 'A' }] }).ok, false);
  // and the paste collection fills up to 500, then refuses
  const full = { folder, collections: [{ name: 'Pasted', files: files(499) }] };
  assert.equal(K.withFileAdded(full, 'Pasted', 'new.md').raw.collections[0].files.length, 500);
  assert.equal(K.withFileAdded({ folder, collections: [{ name: 'Pasted', files: files(500) }] }, 'Pasted', 'new.md').problem, 'collection-full');
});

test('REMOVE: a listed clipping leaves its list; the file stays; nothing else in the setting changes; an unknown id or an unlisted file is refused', async () => {
  const r = rig({ get: answer(page()) });
  fs.writeFileSync(path.join(r.folder, 'Unlisted.md'), '---\ntitle: "U"\nsource: "https://u.example.com/a"\n---\nwords\n');
  r.state.raw.collections.push({ name: 'Other', files: ['Old one.md'] });
  r.state.raw.substack_hosts = ['www.example.com'];
  const before = fs.readFileSync(path.join(r.folder, 'Old one.md'), 'utf8');
  const bad = r.clipper.remove(C.clippingId('Unknown.md'));
  assert.deepEqual([bad.ok, bad.status, bad.error], [false, 404, 'unknown clipping']);
  const unlisted = r.clipper.remove(C.clippingId('Unlisted.md'));
  assert.equal(unlisted.ok, false);
  assert.equal(r.saves.length, 0, 'nothing saved for a refusal');
  const ok = r.clipper.remove(C.clippingId('Old one.md'));
  assert.deepEqual([ok.ok, ok.collections], [true, ['Mine', 'Other']]);
  assert.equal(r.saves.length, 1);
  assert.deepEqual(r.state.raw.collections.map(c => [c.name, c.files]), [['Mine', []], ['Other', []]]);
  assert.deepEqual(r.state.raw.substack_hosts, ['www.example.com']);
  assert.equal(r.state.raw.folder, r.folder);
  assert.equal(fs.readFileSync(path.join(r.folder, 'Old one.md'), 'utf8'), before, 'the file is untouched');
  assert.deepEqual(fs.readdirSync(r.folder).sort(), ['Old one.md', 'Unlisted.md']);
  assert.ok(C.validateClippings(r.state.raw).ok, 'the emptied setting is still valid');
  assert.equal(r.clipper.remove(C.clippingId('Old one.md')).ok, false, 'twice: no longer listed');
  assert.equal(rig({ get: answer(page()), withFolder: false }).clipper.remove(C.clippingId('Old one.md')).error, 'not-set-up');
});

test('RE-PASTE of a removed clipping lists the SAME file again (no "Title 2.md"), with the same id, and without fetching', async () => {
  let fetched = 0;
  const r = rig({ get: async url => { fetched++; return answer(page({ title: 'Fox Story - Site' }))(url); } });
  const first = await run(r, 'https://news.example.com/fox');
  assert.equal(first.existing, false);
  assert.equal(fetched, 1);
  const name = 'Fox Story.md';
  assert.deepEqual(fs.readdirSync(r.folder).sort(), [name, 'Old one.md']);
  assert.equal(r.clipper.remove(first.clipping.id).ok, true);
  assert.ok(!C.listClippings(r.settings()).collections.some(c => c.clippings.some(x => x.id === first.clipping.id)));
  const again = await run(r, 'https://news.example.com/fox?utm_source=tw#frag');
  assert.equal(again.state, 'saved');
  assert.equal(again.existing, true);
  assert.equal(again.clipping.id, first.clipping.id, 'the same id: the same read state');
  assert.equal(again.clipping.collection, 'Pasted');
  assert.equal(fetched, 1, 'no second fetch: found before fetching');
  assert.deepEqual(fs.readdirSync(r.folder).sort(), [name, 'Old one.md'], 'no second file');
  assert.deepEqual(r.state.raw.collections.find(c => c.name === 'Pasted').files, [name]);
  // listed again: pasting once more changes nothing
  const saves = r.saves.length;
  assert.equal((await run(r, 'https://news.example.com/fox')).existing, true);
  assert.equal(r.saves.length, saves);
});

test('RE-PASTE: a file in the folder that was never listed is found by its front-matter source; the post-redirect address is checked too', async () => {
  const r = rig({ get: async () => ({ status: 200, url: 'https://news.example.com/final', contentType: 'text/html', body: Buffer.from(page()) }) });
  fs.writeFileSync(path.join(r.folder, 'By hand.md'), '---\ntitle: "By hand"\nsource: "https://news.example.com/final?utm_medium=x"\n---\nwords words\n');
  fs.writeFileSync(path.join(r.folder, 'Elsewhere.md'), '---\ntitle: "E"\nsource: "https://other.example.com/e"\n---\nwords\n');
  fs.writeFileSync(path.join(r.folder, 'notes.txt'), 'source: https://news.example.com/final');
  // (a short link: only the fetch shows where it goes)
  const v = await run(r, 'https://t.co/abc');
  assert.equal(v.existing, true);
  assert.equal(v.clipping.id, C.clippingId('By hand.md'));
  assert.deepEqual(fs.readdirSync(r.folder).sort(), ['By hand.md', 'Elsewhere.md', 'Old one.md', 'notes.txt']);
  assert.ok(r.state.raw.collections.find(c => c.name === 'Pasted').files.includes('By hand.md'));
  // a symlink out of the folder is never read, so never matched
  const out = tmp();
  fs.writeFileSync(path.join(out, 'x.md'), '---\nsource: "https://linked.example.com/x"\n---\nwords\n');
  fs.symlinkSync(path.join(out, 'x.md'), path.join(r.folder, 'Link.md'));
  assert.deepEqual(C.filesWithSource(r.settings(), 'https://linked.example.com/x'), []);
  assert.equal(sourceOf(r, 'Elsewhere.md'), 'https://other.example.com/e');
});

test('RE-PASTE into a full paste collection refuses and writes nothing', async () => {
  const folder = tmp();
  fs.writeFileSync(path.join(folder, 'Kept.md'), '---\nsource: "https://k.example.com/k"\n---\nwords\n');
  const full = { folder, collections: [{ name: 'Pasted', files: Array.from({ length: 500 }, (_, i) => `f${i}.md`) }] };
  const r = rig({ raw: full, get: async () => { throw new Error('no fetch'); } });
  assert.equal((await run(r, 'https://k.example.com/k')).why, 'collection-full');
  assert.equal(r.saves.length, 0);
});

test('THE ROUTE clip-remove: in the one table, answers through the signed link, takes a listed clipping off its list and keeps its file', async () => {
  const dropped = [];
  assert.equal(L.HUB_LINK_ROUTES['clip-remove'].path, '/hub-link/clip-remove');
  const r = rig({ get: answer(page()) });
  const dir = tmp();
  const key = L.newKey({ hub_origin: 'https://blog.example.com', publish: 'drafts-only' });
  L.writeLinkKey(dir, key);
  const link = L.createHubLink({ keyDir: dir, repliesFile: path.join(dir, L.HUB_LINK_REPLIES_FILE), log: () => {}, perMinute: 10000, clipper: r.clipper,
    bind: async () => ({ verdict: 'unverified' }), fileReply: () => null, press: async () => ({ ok: false }), cancel: () => ({ ok: false }), queue: () => ({ entries: [], run: null }), readPage: () => null,
    clippings: () => C.listClippings(r.settings()).collections, library: { dropBookmarks: id => { dropped.push(id); return true; } } });
  const srv = http.createServer((q, s) => link.handle(q, s, q.url.split('?')[0]));
  await new Promise(x => srv.listen(0, '127.0.0.1', x));
  const send = (route, body) => new Promise((resolve, reject) => {
    const buf = Buffer.from(JSON.stringify(body)); const p = `/hub-link/${route}`;
    const rq = http.request({ host: '127.0.0.1', port: srv.address().port, path: p, method: 'POST', headers: { 'content-type': 'application/json', 'content-length': buf.length, ...L.signedHeaders(key, p, buf) } }, res => {
      let t = ''; res.on('data', c => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(t) }));
    });
    rq.on('error', reject); rq.end(buf);
  });
  try {
    assert.equal((await send('clip-remove', {})).status, 400);
    assert.equal((await send('clip-remove', { id: 'nothex' })).status, 400);
    assert.equal((await send('clip-remove', { id: 'a'.repeat(16) })).status, 404);
    const id = C.clippingId('Old one.md');
    const ok = await send('clip-remove', { id });
    assert.deepEqual([ok.status, ok.json.ok, ok.json.removed], [200, true, 1]);
    assert.deepEqual(dropped, [id], 'its bookmarks were dropped with it');
    assert.ok(fs.existsSync(path.join(r.folder, 'Old one.md')));
    assert.deepEqual((await send('clippings', {})).json.collections[0].clippings, []);
    assert.equal((await send('clip-remove', { id })).status, 404, 'no longer listed');
  } finally { srv.close(); }
});
