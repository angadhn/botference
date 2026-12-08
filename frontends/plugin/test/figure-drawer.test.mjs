// figure-drawer.test.mjs — how the drawer draws a plot in a /tk passage's agent box (drawer.js fillFigures), without a browser:
// the placeholder, the one view each figure is in and the moves between them, and the fallbacks. (figure-live-browser.test.mjs
// is the real Chromium with the real extension.)
//   node frontends/plugin/test/figure-drawer.test.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const { GlobalWindow } = await import(path.join(here, '..', '..', '..', 'tests', 'node_modules', 'happy-dom', 'lib', 'index.js'));
const w = new GlobalWindow({ url: 'https://example.com/article' });
for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'DocumentFragment', 'navigator', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'MutationObserver', 'Event', 'KeyboardEvent', 'MouseEvent', 'Blob', 'FileReader', 'EventTarget', 'getSelection', 'ResizeObserver']) {
  if (!(k in globalThis) || k === 'window' || k === 'document' || k === 'navigator' || k === 'Blob' || k === 'FileReader') {
    try { globalThis[k] = w[k] ?? w; } catch (_) { Object.defineProperty(globalThis, k, { configurable: true, value: w[k] }); }
  }
}
const require = createRequire(import.meta.url);
const D = require(path.join(here, '..', 'extension', 'drawer.js'));
let pass = 0, fail = 0; const failures = [];
const ok = (name, cond, detail) => { if (cond) pass++; else { fail++; failures.push(name + (detail ? '\n      ' + detail : '')); } };
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));

const LINE = '<iframe src="/assets/plots/essay/wave.html" title="A wave" height="320"></iframe>';
const page = text => ({ url: 'https://example.com/article', title: 'A', threads: [],
  page_chat: [{ author: 'reader', ts: '2026-11-21T10:00:00Z', text: 'Before.\n/tk plot it', provenance: 'owner-typed',
    gaps: [{ id: 'g0', instruction: 'plot it', mode: 'filled-by-agent', text, agent: 'claude', at: 't' }] }] });
const make = extra => {
  const asked = [];
  const d = D.create({ isTrusted: () => true, cssText: '.panel{}', onModels: async () => ({ ok: true, current: {}, options: {} }), onBlygCheck: async () => ({ ok: true, status: 'not-a-blyg' }),
    fetchFigure: async p => { asked.push(p); return { ok: true, url: 'http://127.0.0.1:4189/figure?path=' + encodeURIComponent(p), data: { html: '<p>plot</p>' } }; },
    figureFrameUrl: () => 'chrome-extension://abc/figure.html', ...extra });
  d.setConn(true); d.setAuthor('reader'); d.open('chat');
  return { d, asked };
};
let SH = null;
const inShadow = sel => (SH ? [...SH.querySelectorAll(sel)] : []);

// 1. a frame, sandboxed, script only, the passage's height, the line is gone from the text
{
  const { d, asked } = make(); SH = d.shadow;
  d.setPage(page(`Here it is.\n\n${LINE}\n\nUse the slider.`));
  await tick(50);
  const fr = inShadow('.gapfig iframe');
  ok('the iframe line becomes a frame element', fr.length === 1);
  ok('sandboxed: allow-scripts and nothing else (no same-origin)', fr[0] && fr[0].getAttribute('sandbox') === 'allow-scripts');
  ok('the extension\'s own sandboxed page is its source', fr[0] && fr[0].getAttribute('src') === 'chrome-extension://abc/figure.html');
  ok('the height the passage asked for', fr[0] && fr[0].style.height === '320px');
  ok('the companion was asked for exactly that plot', asked.length === 1 && asked[0] === 'assets/plots/essay/wave.html');
  ok('the text around it is still text, the tag is not', !/<iframe/.test(document.body.innerHTML + inShadow('.gaptext').map(x => x.textContent).join('')));
  ok('the passage\'s words stay', inShadow('.gaptext').map(x => x.textContent).join(' ').includes('Use the slider.'));
  // a passage with the same line twice asks once
}
// 2. no frame address (the extension was reloaded under the tab): the link at once
{
  const { d } = make({ figureFrameUrl: () => '' }); SH = d.shadow;
  d.setPage(page(`${LINE}`));
  await tick(50);
  const t = inShadow('.gapfig').map(x => x.textContent).join(' ');
  ok('no frame address: a link, not a blank box', /Open the figure in a tab/.test(t) && inShadow('.gapfig a').length === 1);
  const a = inShadow('.gapfig a')[0];
  ok('the link opens the companion\'s sandboxed page in a tab, without the opener', a && /\/figure\?path=assets%2Fplots%2Fessay%2Fwave\.html$/.test(a.getAttribute('href')) && /noopener/.test(a.getAttribute('rel')) && a.getAttribute('target') === '_blank');
}
// 3. a frame that never says it is alive (a page that refuses to frame it): the link after the wait
{
  const { d } = make(); SH = d.shadow;
  d.setPage(page(`${LINE}`));
  await tick(3400);
  ok('a frame with no sign of life becomes the link', inShadow('.gapfig a').length === 1 && inShadow('.gapfig iframe').length === 0);
}
// 4. the companion does not have it: its own words, the path, no frame
{
  const { d } = make({ fetchFigure: async () => ({ ok: false, status: 404, error: 'no such plot' }) }); SH = d.shadow;
  d.setPage(page(`${LINE}`));
  await tick(50);
  const t = inShadow('.gapfig').map(x => x.textContent).join(' ');
  ok('a missing figure is said plainly', /The interactive figure \(assets\/plots\/essay\/wave\.html\) is not shown here: no such plot\./.test(t) && inShadow('.gapfig iframe').length === 0);
}
// 5. something that is not the exact standalone line stays text (never a frame)
{
  const { d, asked } = make(); SH = d.shadow;
  d.setPage(page('Look: <iframe src="https://evil.example/x"></iframe> and <iframe src="/assets/plots/a/b.html"></iframe> inline.'));
  await tick(50);
  ok('only the standalone line of the site\'s own plots is a figure', inShadow('.gapfig').length === 0 && asked.length === 0);
}
console.log(`${pass} passed, ${fail} failed`);
for (const f of failures) console.log('  FAIL ' + f);
process.exit(fail ? 1 : 0);
