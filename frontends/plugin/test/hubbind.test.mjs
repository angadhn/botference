// hubbind.test.mjs — the extension's reading of a selection on the owner's hosted Hub page (extension/hubbind.js).
//
//   node --test test/hubbind.test.mjs
//
// The binding attributes are honoured ONLY on the owner's listed hosted Hub pages; on any other website a page that writes the same
// attributes is not believed.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { Window } = await import(path.join(HERE, '..', '..', '..', 'tests', 'node_modules', 'happy-dom', 'lib', 'index.js'));
const H = createRequire(import.meta.url)('../extension/hubbind.js');
const ID1 = '00000000000000000000000001', ID2 = '00000000000000000000000002';
const HUBS = ['https://hub.example.com/blyg/hub'];
const HUB = 'https://hub.example.com/blyg/hub';

function doc(html) {
  const w = new Window({ url: HUB });
  w.document.body.innerHTML = html;
  return w.document;
}
const entry = (id, text, extra = '') => `<article class="hub-entry"><div class="hub-entry-body" data-blyg-page="https://alpha.example.test/notes/f/${id}/" data-blyg-origin="https://alpha.example.test/notes/" data-blyg-id="${id}" data-blyg-version="3"${extra}><p>${text}</p></div></article>`;
const rangeIn = (d, a, b) => { const r = d.createRange(); r.setStart(a, 1); r.setEnd(b, 3); return r; };

test('HONOURED on the Hub: a node inside a post\'s text is bound to that post (page, origin, id, version)', () => {
  const d = doc(entry(ID1, 'alpha words') + entry(ID2, 'beta words'));
  const t1 = d.querySelectorAll('p')[0].firstChild, t2 = d.querySelectorAll('p')[1].firstChild;
  assert.deepEqual(H.bindingOf(t1, HUB, HUBS), { page: `https://alpha.example.test/notes/f/${ID1}/`, origin: 'https://alpha.example.test/notes/', id: ID1, version: 3 });
  assert.equal(H.bindingOf(t2, HUB, HUBS).id, ID2);
  assert.equal(H.bindingOf(d.body, HUB, HUBS), null, 'outside any post\'s text');
  const one = H.selectionBinding(rangeIn(d, t1, t1), HUB, HUBS);
  assert.equal(one.verdict, 'one');
  assert.equal(one.binding.id, ID1);
  assert.deepEqual(H.BINDING_VERDICTS, ['none', 'one', 'cross']);
});

test('IGNORED elsewhere: the same markup on any other page binds nothing, however it is written', () => {
  const d = doc(entry(ID1, 'alpha words'));
  const t1 = d.querySelector('p').firstChild;
  for (const url of ['https://evil.example.test/blyg/hub', 'https://evil.example.test/some-post', 'http://127.0.0.1:4189/hub', 'http://127.0.0.1:4189/following', 'https://alpha.example.test/notes/t/x/']) {
    assert.equal(H.bindingOf(t1, url, HUBS), null, url);
    const sel = H.selectionBinding(rangeIn(d, t1, t1), url, HUBS);
    assert.deepEqual([sel.verdict, sel.binding], ['none', null], url);
  }
  // …and with no hosted Hub listed, not honoured even on the right path
  assert.equal(H.bindingOf(t1, 'http://127.0.0.1:4189/hub', []), null);
  assert.equal(H.isHubPage('http://127.0.0.1:4189/hub', HUBS), false, 'the companion serves no Hub page of its own');
});

test('a selection that begins in one post and ends in another, or in none, is refused', () => {
  const d = doc(entry(ID1, 'alpha words') + '<p id="outside">outside text</p>' + entry(ID2, 'beta words'));
  const [p1, p2] = [...d.querySelectorAll('.hub-entry-body p')].map(p => p.firstChild);
  const out = d.getElementById('outside').firstChild;
  assert.equal(H.selectionBinding(rangeIn(d, p1, p2), HUB, HUBS).verdict, 'cross');
  assert.equal(H.selectionBinding(rangeIn(d, p1, out), HUB, HUBS).verdict, 'cross');
  assert.equal(H.selectionBinding(rangeIn(d, out, p2), HUB, HUBS).verdict, 'cross');
  assert.equal(H.selectionBinding(rangeIn(d, out, out), HUB, HUBS).verdict, 'none');
  assert.equal(H.selectionBinding(null, HUB, HUBS).verdict, 'none');
});

test('a binding whose attributes are not valid is not believed, even on the Hub', () => {
  for (const [what, html] of [
    ['a page that is not http(s)', entry(ID1, 'x').replace('https://alpha.example.test/notes/f/', 'javascript:alert(1)//')],
    ['an id that is not an id', entry('not-an-id', 'x')],
    ['an origin without its trailing slash', entry(ID1, 'x').replace('notes/"', 'notes"')],
    ['a version that is not a number', entry(ID1, 'x').replace('data-blyg-version="3"', 'data-blyg-version="three"')],
    ['a version below one', entry(ID1, 'x').replace('data-blyg-version="3"', 'data-blyg-version="0"')]]) {
    const d = doc(html);
    assert.equal(H.bindingOf(d.querySelector('p').firstChild, HUB, HUBS), null, what);
  }
});

test('the extension is wired to it: loaded before content.js, asks the worker for the hosted Hub list, posts a Hub selection to the post\'s own page with no hints, stands down for the Feed\'s own pill', () => {
  const ext = f => fs.readFileSync(path.join(HERE, '..', 'extension', f), 'utf8');
  const manifest = JSON.parse(ext('manifest.json'));
  const js = manifest.content_scripts[0].js;
  assert.ok(js.indexOf('hubbind.js') > -1 && js.indexOf('hubbind.js') < js.indexOf('content.js'));
  assert.match(ext('background.js'), /case 'hosted-hubs':[^\n]*hubs: CFG\.hostedHubsOf\(CONF\.hosted_hubs/);
  const c = ext('content.js');
  assert.match(c, /HubBind\.selectionBinding\(sel\.getRangeAt\(0\), HREF, HOSTED_HUBS\)/);
  assert.match(c, /data-bfp-extension/);
  const save = /async function saveOnHubPost[\s\S]*?\n  }\n/.exec(c)[0];
  assert.match(save, /api\('POST', '\/following\/hold', \{ origin: h\.origin, id: h\.id \}\)/);
  assert.match(save, /held\.data && held\.data\.url/);
  assert.ok(!/url: h\.page/.test(save), 'never the address the page markup states');
  assert.ok(!/blyg_hints/.test(save), 'no hints: the identity is the document\'s');
  assert.match(c, /if \(pendingSel && pendingSel\.hub\) return saveOnHubPost/);
});

const CFG = createRequire(import.meta.url)('../extension/config.js');
test('the owner\'s HOSTED Hub pages are honoured too: exactly the listed https pages, nothing else', () => {
  const HUBS = ['https://hub.example.com/blyg/hub'];
  assert.equal(H.isHubPage('https://hub.example.com/blyg/hub', HUBS), true);
  assert.equal(H.isHubPage('https://hub.example.com/blyg/hub/', HUBS), true, 'a trailing slash is the same page');
  assert.equal(H.isHubPage('https://hub.example.com/blyg/hub?view=archive', HUBS), true, 'the query is the view, not another page');
  for (const [url, why] of [['https://other.example.com/blyg/hub', 'an unlisted origin, the same path'],
    ['https://hub.example.com/blyg/other', 'a different path on a listed origin'], ['https://hub.example.com/hub', 'a path the owner did not list'],
    ['https://hub.example.com/blyg/hub/x', 'a deeper path'], ['http://hub.example.com/blyg/hub', 'not https'],
    ['https://hub.example.com:8443/blyg/hub', 'another port']]) assert.equal(H.isHubPage(url, HUBS), false, why);
  assert.equal(H.isHubPage('https://hub.example.com/blyg/hub', ['http://hub.example.com/blyg/hub']), false, 'a listed http address is never honoured');
  const d = doc(entry(ID1, 'alpha words'));
  const t1 = d.querySelector('p').firstChild;
  assert.equal(H.selectionBinding(rangeIn(d, t1, t1), 'https://hub.example.com/blyg/hub', HUBS).verdict, 'one');
  assert.equal(H.selectionBinding(rangeIn(d, t1, t1), 'https://hub.example.com/blyg/other', HUBS).verdict, 'none');
  assert.equal(H.selectionBinding(rangeIn(d, t1, t1), 'https://other.example.com/blyg/hub', HUBS).verdict, 'none');
});

test('the hosted Hub list (config.js hostedHubsOf): https, an exact page, at most five, set only in extension storage', () => {
  assert.deepEqual(CFG.hostedHubsOf('https://hub.example.com/blyg/hub/\nhttps://hub.example.com/blyg/hub').value, ['https://hub.example.com/blyg/hub']);
  for (const bad of ['http://hub.example.com/blyg/hub', 'https://u:p@hub.example.com/hub', 'https://hub.example.com/hub?x=1', 'https://hub.example.com/hub#a', 'https://hub.example.com/', 'javascript:alert(1)', 'not-a-url']) {
    const r = CFG.hostedHubsOf(bad);
    assert.deepEqual(r.value, [], bad);
    assert.equal(r.refused.length, 1, bad);
  }
  const many = CFG.hostedHubsOf(Array.from({ length: 7 }, (_, i) => `https://h${i}.example.com/hub`));
  assert.equal(many.value.length, CFG.HOSTED_HUBS_MAX);
  assert.equal(many.refused.length, 2);
  assert.equal(CFG.KEYS.hostedHubs, 'bfp:hosted-hubs');
  const opts = fs.readFileSync(path.join(HERE, '..', 'extension', 'options.html'), 'utf8');
  assert.match(opts, /id="hosted-hubs"/);
});
