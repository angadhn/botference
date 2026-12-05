// hubnotes.test.mjs — the owner's existing notes shown on followed posts on a hosted Hub page (extension/hubnotes.js).
//
//   node --test test/hubnotes.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { Window } = await import(path.join(HERE, '..', '..', '..', 'tests', 'node_modules', 'happy-dom', 'lib', 'index.js'));
const req = createRequire(import.meta.url);
const Bind = req('../extension/hubbind.js');
const N = req('../extension/hubnotes.js');
const Anchor = req('../extension/anchor.js');
const ID1 = '00000000000000000000000001', ID2 = '00000000000000000000000002';
const HUB = 'https://hub.example.com/blyg/hub', HUBS = [HUB];
const PAGE1 = `https://alpha.example.test/notes/f/${ID1}/`, PAGE2 = `https://alpha.example.test/notes/f/${ID2}/`;
const entry = (id, text) => `<article><div class="body" data-blyg-page="https://alpha.example.test/notes/f/${id}/" data-blyg-origin="https://alpha.example.test/notes/" data-blyg-id="${id}" data-blyg-version="1"><p>${text}</p></div></article>`;

function setup(url, fetchPage) {
  const w = new Window({ url });
  w.document.body.innerHTML = entry(ID1, 'The quick brown fox jumps over the lazy dog.') + entry(ID2, 'Second post about nothing.');
  globalThis.document = w.document;   // anchor.js reads the global document for its marks
  const hn = N.create({ doc: w.document, anchor: Anchor, bind: Bind, hubs: HUBS, href: url, fetchPage });
  return { w, d: w.document, hn };
}

test('moveTo refuses an illegal move and an unknown state', () => {
  const e = { state: 'none' };
  assert.throws(() => N.moveTo(e, 'shown'));
  assert.throws(() => N.moveTo(e, 'bogus'));
  N.moveTo(e, 'loading'); N.moveTo(e, 'failed'); N.moveTo(e, 'loading'); N.moveTo(e, 'shown');
  assert.equal(e.state, 'shown');
  assert.throws(() => N.moveTo(e, 'failed'));
  assert.deepEqual(N.POST_STATES, ['none', 'loading', 'shown', 'failed']);
});

test('on the Hub: each post asks for ITS record, highlights the quote inside that post only, lists notes with a link', async () => {
  const asked = [];
  const rec = { url: PAGE1, threads: [
    { id: 't1', quote: 'brown fox', prefix: 'quick ', suffix: ' jumps', status: 'open', msgs: [{ author: 'me', text: 'nice phrase' }] },
    { id: 't2', quote: 'not in the post', msgs: [{ text: 'gone' }] },
  ] };
  const { d, hn } = setup(HUB, async u => { asked.push(u); return u === PAGE1 ? rec : null; });
  await hn.scan();
  assert.deepEqual(asked.sort(), [PAGE1, PAGE2].sort());
  const bodies = d.querySelectorAll('.body');
  const marks = bodies[0].querySelectorAll('mark.bfp-hubnote');
  assert.equal(marks.length, 1);
  assert.equal(marks[0].textContent, 'brown fox');
  assert.equal(d.querySelectorAll('mark.bfp-hubnote').length, 1, 'nothing painted in the other post');
  const lists = d.querySelectorAll('.bfp-hubnotes');
  assert.equal(lists.length, 1);
  assert.match(lists[0].textContent, /nice phrase/);
  assert.match(lists[0].textContent, /not in the post/, 'an unplaced note is still listed');
  assert.equal(lists[0].querySelector('a').getAttribute('href'), PAGE1);
  assert.equal(hn.stateOf(bodies[0]), 'shown');
  assert.equal(hn.stateOf(bodies[1]), 'shown');
  await hn.scan();   // idempotent: a second scan asks nothing
  assert.equal(asked.length, 2);
  assert.equal(d.querySelectorAll('mark.bfp-hubnote').length, 1);
});

test('a failed read is named failed, shows nothing, and refresh can try again', async () => {
  let up = false;
  const rec = { threads: [{ id: 't1', quote: 'lazy dog', msgs: [{ text: 'x' }] }] };
  const { d, hn } = setup(HUB, async () => { if (!up) throw new Error('down'); return rec; });
  await hn.scan();
  const b = d.querySelector('.body');
  assert.equal(hn.stateOf(b), 'failed');
  assert.equal(d.querySelectorAll('.bfp-hubnotes').length, 0);
  up = true;
  await hn.refresh();
  assert.equal(hn.stateOf(b), 'shown');
  assert.equal(d.querySelectorAll('mark.bfp-hubnote').length, 1);
  await hn.refresh();   // re-reading does not stack a second list or mark
  assert.equal(d.querySelectorAll('.bfp-hubnotes').length, 2, 'one per post that has notes (both posts get the same record here)');
  assert.equal(d.querySelectorAll('.body')[0].querySelectorAll('mark.bfp-hubnote').length, 1);
});

test('NOT honoured elsewhere: the same markup on any other page asks nothing and draws nothing', async () => {
  let asked = 0;
  const { d, hn } = setup('https://evil.example.test/blyg/hub', async () => { asked++; return { threads: [] }; });
  await hn.scan();
  assert.equal(asked, 0);
  assert.equal(d.querySelectorAll('.bfp-hubnotes, mark.bfp-hubnote').length, 0);
});
