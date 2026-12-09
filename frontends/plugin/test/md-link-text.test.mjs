// The drawer's renderer draws emphasis, bold and code inside a link's words, and never a link inside a link (happy-dom stands in for the browser).
//   node test/md-link-text.test.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const { GlobalWindow } = await import(path.join(here, '..', '..', '..', 'tests', 'node_modules', 'happy-dom', 'lib', 'index.js'));
const w = new GlobalWindow({ url: 'http://localhost/' });
for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'DocumentFragment', 'navigator', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'MutationObserver']) {
  if (!(k in globalThis) || k === 'window' || k === 'document') globalThis[k] = w[k] ?? w;
}
const D = createRequire(import.meta.url)(path.join(here, '..', 'extension', 'drawer.js'));
let pass = 0, fail = 0;
const ok = (name, cond, detail) => { if (cond) pass++; else { fail++; console.log('  FAIL ' + name + (detail ? ' ' + detail : '')); } };
const draw = src => { const h = w.document.createElement('div'); h.appendChild(D.renderMarkdown(src, false)); return h; };

const a = draw('See [*The Dynamics of Intelligence Explosions*](https://example.com/paper) here.').querySelector('a');
ok('the link is there, to the address', a && a.getAttribute('href') === 'https://example.com/paper');
ok('its words are emphasised', a && a.querySelector('em') && a.querySelector('em').textContent === 'The Dynamics of Intelligence Explosions', a && a.innerHTML);
ok('no asterisk is left', a && !/\*/.test(a.textContent));
const b = draw('[**bold** and `code` and *it*](https://example.com/x)').querySelector('a');
ok('bold, code and italics in one link', b && b.querySelector('strong') && b.querySelector('code') && b.querySelector('em'), b && b.innerHTML);
const c = draw('[https://inner.example/y](https://example.com/z)');
ok('a link inside a link is flattened to its words', c.querySelectorAll('a').length === 1 && c.querySelector('a').textContent === 'https://inner.example/y', c.innerHTML);
ok('an unsafe address is still not a link', draw('[*x*](javascript:alert(1))').querySelectorAll('a').length === 0);
ok('a plain link is as it was', draw('[plain](https://example.com/p)').querySelector('a').textContent === 'plain');
console.log(`md-link-text: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
