// thread-order-drawer.test.mjs — comment numbers in the drawer: the panel's numbers, the badges on the highlights in the page, and "the N threads
// above" in the publish dialog all follow the one list the drawer is given (the companion's: written order unless the owner set one).
//
//   node frontends/plugin/test/thread-order-drawer.test.mjs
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
const CFG = require(path.join(here, '..', 'extension', 'config.js'));
globalThis.BFPConfig = CFG;
w.BFPConfig = CFG;
const D = require(path.join(here, '..', 'extension', 'drawer.js'));

//, not just the drawer's mocked server.
let pass = 0, fail = 0; const failures = [];
const ok = (name, cond, detail) => { if (cond) pass++; else { fail++; failures.push(name + (detail ? '\n      ' + detail : '')); } };
const eq = (name, got, want) => ok(name, JSON.stringify(got) === JSON.stringify(want), 'got  ' + JSON.stringify(got) + '\n      want ' + JSON.stringify(want));
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
// a click that starts or carries on a publish counts only once the dialog has been on screen, unobstructed and still for 500 ms
// (the readiness check runs 40 ms after the 500; the margin is for a loaded machine running the suites in parallel)
const settle = () => tick(800);


const mine = (text, ts) => ({ author: 'owner', ts, text, provenance: 'owner-typed', channel: 'drawer' });
// the page as the companion hands it: written order (b was written before a, though a sits earlier in the text)
const PAGE = () => ({ url: 'https://example.com/article', title: 'An article', page_chat: [], threads: [
  { id: 'b', quote: 'late in the text', msgs: [mine('Written first.', '2026-12-01T10:00:00Z')] },
  { id: 'a', quote: 'early in the text', msgs: [mine('Written second.', '2026-12-02T10:00:00Z')] },
  { id: 'c', quote: 'middle', msgs: [mine('Written third.', '2026-12-03T10:00:00Z')] } ] });
const publish = async () => ({ ok: true, run: { mode: 'idle', can: [] }, confirm: 'never', earlier: null });
const drawer = D.create({ isTrusted: () => true, cssText: '.panel{}', onModels: async () => ({ ok: true, current: {}, options: {} }),
  onBlygCheck: async () => ({ ok: true, status: 'not-a-blyg' }), onBlygPublish: publish, onThreadOrder: async () => ({ ok: true }) });
drawer.setConn(true); drawer.setAuthor('owner'); drawer.setOwner(true); drawer.open('comments'); drawer.setPage(PAGE());
// the highlights in the page, where the TEXT puts them (a above b above c is not the written order)
const tops = { a: 100, b: 300, c: 200 };
for (const id of ['a', 'b', 'c']) {
  const m = document.createElement('mark'); m.className = 'bfp-hl'; m.setAttribute('data-bfp', id); m.textContent = id; document.body.appendChild(m);
  m.getClientRects = () => [{ left: 10, right: 60, top: tops[id], bottom: tops[id] + 14, width: 50, height: 14 }];
}
await tick(20);
globalThis.innerHeight = 800; globalThis.innerWidth = 1000;
const q = sel => drawer.shadow.querySelector(sel);
const qa = sel => [...drawer.shadow.querySelectorAll(sel)];
q('[data-act="order-toggle"]').click(); await tick(50); drawer.setPage(PAGE()); await tick(50);
const panel = qa('.order-handle').map(b => [b.closest('[data-thread], .thread, .card') ? '' : '', b.textContent.trim()]).map(x => x[1]);
eq('the panel numbers the comments in the order written', panel, ['#1 ⋮⋮', '#2 ⋮⋮', '#3 ⋮⋮']);
const ids = qa('.order-handle').map(b => b.dataset.orderDrag);
eq('…#1 is the first written, though it sits last in the text', ids, ['b', 'a', 'c']);
await tick(60);
const badges = qa('.highlight-order-number').map(n => [n.textContent, n.style.top]);
const byTop = Object.fromEntries(badges.map(([n, top]) => [top, n]));
eq('the badges on the highlights carry the same numbers as the panel (a is #2, b is #1, c is #3)', [byTop[`${tops.a - 6}px`], byTop[`${tops.b - 6}px`], byTop[`${tops.c - 6}px`]], ['2', '1', '3']);
// THE THREADS ABOVE in the publish dialog follow the shown order: c is the last written, so b and a are above it (a sits above b in the text)
const dlgPage = PAGE();
drawer.setPage(dlgPage); await tick(20);
q('[data-act="order-toggle"]').click(); await tick(20);
q('.thr-pub[data-target="c"]').click(); await tick(20);
ok('"the 2 threads above": the ones written before it, not the ones above it in the text', /2 threads above/.test(q('.pubdlg') ? q('.pubdlg').textContent : ''), (q('.pubdlg') || { textContent: 'no dialog' }).textContent.slice(0, 300));
q('[data-act="pub-close"]') && q('[data-act="pub-close"]').click(); await tick(5);
drawer.setPage({ ...PAGE(), threads: PAGE().threads.slice().reverse() }); await tick(20);
q('.thr-pub[data-target="b"]').click(); await tick(20);
ok('with the owner\'s own order (b moved to the end), the threads above b are the other two', /2 threads above/.test(q('.pubdlg') ? q('.pubdlg').textContent : ''), (q('.pubdlg') || { textContent: 'no dialog' }).textContent.slice(0, 300));

console.log(`${fail ? '✗' : '✓'} thread-order-drawer — ${pass} passed, ${fail} failed`);
for (const f of failures) console.log('  · ' + f);
process.exit(fail ? 1 : 0);
