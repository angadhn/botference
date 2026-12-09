// viewer-gaps-browser.test.mjs — an agent's passage in the Discuss drawer of the EPUB viewer (an extension page), for a message made in the owner's Hub: the drawer
// draws the filled gap as the agent's block (markdown, maths, a picture under /assets/imgs/ as an <img> from a data: address, a plot in a sandboxed frame, the asked
// line), refuses a picture the companion refuses or that is outside assets/imgs with "(picture not available)", runs nothing from an svg, and follows a rewrite
// done elsewhere without a reload. (Regression: the viewer pages did not load tkgrammar.js, so the drawer drew no gap at all there and threw on typing /tk.)
//   BOTFERENCE_PLAYWRIGHT=<dir with node_modules/playwright> PLAYWRIGHT_BROWSERS_PATH=<browsers> [BF_SHOTS=<dir>] node test/viewer-gaps-browser.test.mjs
// Synthetic book and site only; a scratch companion on its own port and data folder.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHarness } from './harness.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const SRC_EXT = path.join(TEST, '..', 'extension');
// the extension is loaded from a COPY whose drawer's shadow root is open, so the headless driver can read it on an ordinary web page too (a content script's closed root
// cannot be opened from the page); nothing else in it differs
const EXT = fs.mkdtempSync(path.join(os.tmpdir(), 'bf-ext-'));
fs.cpSync(SRC_EXT, EXT, { recursive: true });
fs.writeFileSync(path.join(EXT, 'drawer.js'), fs.readFileSync(path.join(EXT, 'drawer.js'), 'utf8').replace("host.attachShadow({ mode: 'closed' })", "host.attachShadow({ mode: 'open' })"));
const pwDir = process.env.BOTFERENCE_PLAYWRIGHT;
if (!pwDir || !fs.existsSync(path.join(pwDir, 'node_modules', 'playwright'))) { console.log('skipped: set BOTFERENCE_PLAYWRIGHT to a folder with node_modules/playwright'); process.exit(0); }
const { chromium } = createRequire(path.join(pwDir, 'x.js'))('playwright');
const SHOTS = process.env.BF_SHOTS || fs.mkdtempSync(path.join(os.tmpdir(), 'bf-viewer-gaps-'));
fs.mkdirSync(SHOTS, { recursive: true });
const fflate = createRequire(import.meta.url)(path.join(EXT, 'vendor/fflate/fflate.min.js'));
const { tmp, startServer, cleanup } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'vgaps', waitMs: 30000 });
import assert from 'node:assert/strict';

const git = (cwd, ...a) => execFileSync('git', a, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } });
const top = tmp('site');
git(top, 'init', '-q', '-b', 'main'); fs.mkdirSync(path.join(top, '_notes'));
fs.writeFileSync(path.join(top, '_notes', 'old.md'), '---\ncreated: 2020-01-01\nreleased: "2020-01-01"\nblyg: true\nblyg_id: "00000000000000000000000000"\n---\nAn old post.\n');
git(top, 'add', '-A'); git(top, 'commit', '-q', '-m', 'first'); git(top, 'checkout', '-q', '-b', 'wip');
const root = tmp('root');
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
const ok = ['true', '{note}'];
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: { folder: path.join(top, '_notes'), timezone: 'UTC', escape: 'liquid', confirm: 'always', drafts_url: 'https://drafts.example.test{permalink}', commands: { check: ['true'], prepare: ok, plan: ok, apply: ok, publish: ok, discard: ok, abandon: ok } } }));
const srv = await startServer({ root, args: ['--no-agents'], env: {} });
const BASE = srv.base;
console.log('scratch companion', BASE, 'root', root);

// ---- synthetic documents --------------------------------------------------
const enc = s => new TextEncoder().encode(s);
const XH = b => `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title></head><body>${b}</body></html>`;
const epub = fflate.zipSync({
  'mimetype': enc('application/epub+zip'),
  'META-INF/container.xml': enc('<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'),
  'OPS/book.opf': enc(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="bid" version="3.0"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>The Invented Orchard</dc:title><dc:creator>Rowan, Ada</dc:creator><dc:identifier id="bid">9780000000019</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="c1" href="one.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/></spine></package>`),
  'OPS/one.xhtml': enc(XH('<h1>Roots</h1><p>The orchard was quiet in the early morning and nothing stirred.</p><p>A fig tree leaned over the wall and dropped its fruit.</p>')),
});
const files = http.createServer((q, r) => {
  const book = /\.epub/.test(q.url);
  if (/\.html/.test(q.url)) { r.writeHead(200, { 'content-type': 'text/html' }); return r.end('<!doctype html><meta charset="utf-8"><title>A page</title><body style="font:18px serif;margin:40px;max-width:520px"><article><h1>Ordinary page</h1><p>The orchard was quiet in the early morning and nothing stirred.</p><p>A fig tree leaned over the wall and dropped its fruit.</p></article></body>'); }
  r.writeHead(200, { 'content-type': 'application/epub+zip', 'access-control-allow-origin': '*' });
  r.end(Buffer.from(epub));
});
await new Promise(r => files.listen(0, '127.0.0.1', r));
const FILES = `http://127.0.0.1:${files.address().port}`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'dne2e-prof-'));
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1100, height: 800 }, args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
await sw.evaluate(async c => { await chrome.storage.local.set({ 'bfp:companion': c, 'bfp:password': '', 'bfp:handle': 'owner' }); }, BASE);
const EXTID = new URL(sw.url()).host;
// the drawer's shadow root is closed; for this test only it is made open so the headless driver can reach it
await ctx.addInitScript(() => { const o = Element.prototype.attachShadow; Element.prototype.attachShadow = function (i) { return o.call(this, { ...i, mode: 'open' }); }; });

const notes = async url => (await (await fetch(BASE + '/doc-notes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) })).json()).notes;
const noteText = () => { const f = fs.readdirSync(path.join(top, '_notes')).filter(n => n !== 'old.md'); return f.length ? fs.readFileSync(path.join(top, '_notes', f[0]), 'utf8') : ''; };
const until = async (fn, what, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out: ' + what); await new Promise(r => setTimeout(r, 150)); } };
const results = [];
const check = (name, cond, detail) => { results.push([name, !!cond]); console.log(cond ? '  ok  ' : '  FAIL', name, cond ? '' : (detail || '')); };


const FIG_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120" viewBox="0 0 300 120"><rect x="10" y="10" width="280" height="100" fill="none" stroke="#123" stroke-width="3"/><text x="40" y="70" font-size="24" fill="#123">left panel</text></svg>';
// the site checkout of the scratch companion holds the figure
fs.mkdirSync(path.join(top, 'assets/imgs/demo'), { recursive: true });
fs.writeFileSync(path.join(top, 'assets/imgs/demo/fig.svg'), FIG_SVG);
fs.mkdirSync(path.join(top, 'assets/plots/demo'), { recursive: true });
fs.writeFileSync(path.join(top, 'assets/plots/demo/p.html'), '<!doctype html><html><body><div id="x">PLOT-OK</div></body></html>');
const PASSAGE = 'The left panel illustrates the **orchard** with $x^2$ and see [*The Dynamics of Intelligence Explosions*](https://example.com/paper).\n\n![The left panel](/assets/imgs/demo/fig.svg)\n\n<iframe src="/assets/plots/demo/p.html" title="A plot" width="100%" height="300"></iframe>\n\nAnd after.';
const SECOND = 'The new text after a rewrite.';
const readPage = url => (async () => (await (await fetch(BASE + '/page?url=' + encodeURIComponent(url))).json()))();
const pageFile = url => { const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]); return walk(root).find(f => f.endsWith('.json') && !f.endsWith('index.json') && fs.readFileSync(f, 'utf8').includes('"threads"') && fs.readFileSync(f, 'utf8').includes(url)); };
async function setup() {
  const p = await ctx.newPage();
  p.on('pageerror', e => console.log('PAGEERROR', String(e.message).slice(0, 200)));
  p.on('console', m => { if (process.env.DBG) console.log('CONSOLE', m.text().slice(0, 200)); });
  await p.goto(`chrome-extension://${EXTID}/epub/viewer.html?src=` + encodeURIComponent(`${FILES}/book.epub`));
  await p.waitForFunction(() => window.__BFP_BOOK_SAVED, null, { timeout: 60000 });
  const docUrl = await until(async () => { const idx = await (await fetch(BASE + '/index')).json().catch(() => null); const e = idx && Object.values(idx.index || idx).find(x => x && x.kind === 'book'); return e && e.url; }, 'saved');
  return { p, docUrl };
}
async function comment(p, phrase, text) {
  let box = null;
  for (let i = 0; i < 100 && !box; i++) {
    box = await p.evaluate(phrase => {
      const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT); let n;
      while ((n = w.nextNode())) { if (n.parentElement && n.parentElement.closest('.bfp-ui, script, style, #bfp-root')) continue; const at = n.data.indexOf(phrase); if (at < 0) continue; n.parentElement.scrollIntoView({ block: 'center' }); const r = document.createRange(); r.setStart(n, at); r.setEnd(n, at + phrase.length); const rs = r.getClientRects(); if (!rs.length) continue; const f = rs[0], l = rs[rs.length - 1]; return { x1: f.left + 1, y1: f.top + f.height / 2, x2: l.right - 1, y2: l.top + l.height / 2 }; }
      return null; }, phrase);
    if (!box) await p.waitForTimeout(300);
  }
  await p.mouse.move(box.x1, box.y1); await p.mouse.down(); await p.mouse.move(box.x2, box.y2, { steps: 6 }); await p.mouse.up();
  await p.locator('.selpill .selbtn:has-text("comment")').first().click();
  await p.locator('.card.pending textarea').waitFor({ timeout: 8000 });
  await p.locator('.card.pending textarea').fill(text);
  await p.locator('.card.pending textarea').press('Enter');
}
const ISVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120" viewBox="0 0 300 120"><rect x="10" y="10" width="280" height="100" fill="none" stroke="#123" stroke-width="3"/><text x="40" y="70" font-size="24" fill="#123">left panel</text></svg>';
fs.writeFileSync(path.join(top, 'assets/imgs/demo/fig.svg'), ISVG);
fs.writeFileSync(path.join(top, 'assets/imgs/demo/bad.svg'), '<svg xmlns="http://www.w3.org/2000/svg" onload="window.__ran=1"><script>window.__ran=2</script></svg>');
const PASS = 'The left panel illustrates the **orchard** with $x^2$ and see [*The Dynamics of Intelligence Explosions*](https://example.com/paper).\n\n![The left panel](/assets/imgs/demo/fig.svg)\n\n![Refused picture](/assets/imgs/demo/bad.svg)\n\n![Elsewhere](https://example.com/a.png)\n\n<iframe src="/assets/plots/demo/p.html" title="A plot" width="100%" height="260"></iframe>\n\nAnd after.';
try {
  const { p, docUrl } = await setup();
  await comment(p, 'The orchard was quiet', 'Remark.\n/tk-codex draw the left panel');
  await until(async () => (await readPage(docUrl)).threads.length === 1, 'thread');
  await p.waitForTimeout(1200);
  const f = pageFile(docUrl); const rec = JSON.parse(fs.readFileSync(f, 'utf8'));
  const t = rec.threads[0]; t.via = 'hub-link'; const m = t.msgs[0]; m.channel = 'hub-link'; m.provenance = 'owner-typed';
  m.gaps[0] = { ...m.gaps[0], mode: 'filled-by-agent', from: 'hub-link', text: PASS, model: 'm', at: new Date().toISOString() };
  fs.writeFileSync(f, JSON.stringify(rec));
  await p.reload(); await p.waitForFunction(() => window.__BFP_BOOK_SAVED, null, { timeout: 60000 });
  await p.waitForTimeout(1500);
  await p.mouse.click(300, 198);            // the highlighted words: opens the drawer on them
  await p.locator('.gapblock').waitFor({ timeout: 15000 });
  await until(async () => (await p.locator('.gappic img.gappic-img').count()) >= 1, 'the picture');
  await p.waitForTimeout(1500);
  const o = await p.evaluate(() => { const r = [...document.querySelectorAll('*')].map(e => e.shadowRoot).find(s => s && s.querySelector('.gapblock'));
    const g = r.querySelector('.gapblock'); const im = g.querySelector('img.gappic-img');
    return { blocks: r.querySelectorAll('.gapblock').length, from: !!r.querySelector('.fromhub'), asked: (g.querySelector('.gapask') || {}).textContent, text: g.innerText,
      strong: (g.querySelector('strong') || {}).textContent, imgOk: !!im && im.naturalWidth > 0, imgSrc: im && im.src.slice(0, 26), cap: (g.querySelector('.gappic-cap') || {}).textContent,
      bg: im && getComputedStyle(im).backgroundColor, frames: g.querySelectorAll('iframe.figframe').length, ran: window.__ran === undefined, rawLine: /\/tk-codex/.test(r.querySelector('.reply').innerText),
    linkEm: (g.querySelector('a em') || {}).textContent, why: (() => { const d = g.querySelector('details.gapwhy'); const sm = d && d.querySelector('summary'); return d && { closed: !d.open, label: sm.getAttribute('aria-label'), who: (d.querySelector('.gapwho') || {}).textContent, hiddenAsk: !d.querySelector('.gapask').checkVisibility({ contentVisibilityAuto: true, visibilityProperty: true }) }; })() }; });
  console.log('R', JSON.stringify(o));
  check('hub-made message: the passage block is drawn', o.blocks === 1 && o.from);
  check('its asked line is the drawer\'s own', /^draw the left panel$/.test(o.asked || ''), o.asked);
  check('markdown drawn (bold)', o.strong === 'orchard');
  check('an italic link: the words are emphasised, no asterisks left', o.linkEm === 'The Dynamics of Intelligence Explosions' && !/\*/.test(o.text), JSON.stringify([o.linkEm]));
  check('the instruction is behind a closed disclosure with the agent name; it opens by click and by keyboard', o.why && o.why.closed && o.why.label === 'Show the instruction' && o.why.who === 'codex' && o.why.hiddenAsk, JSON.stringify(o.why));
  check('the svg is an <img> from a data: address and drew; caption under it; light ground', o.imgOk && /^data:image\/svg\+xml/.test(o.imgSrc) && o.cap === 'The left panel' && o.bg === 'rgb(255, 255, 255)', JSON.stringify([o.imgOk, o.imgSrc, o.cap, o.bg]));
  check('refused and outside pictures say so', /Refused picture \(picture not available\)/.test(o.text) && /Elsewhere \(picture not available\)/.test(o.text), o.text);
  check('the plot frame is there', o.frames === 1);
  check('nothing ran', o.ran);
  check('no raw /tk line left in the bubble', !o.rawLine);
  await p.screenshot({ path: `${SHOTS}/drawer-hub-made.png` });
  await p.evaluate(() => { const r = [...document.querySelectorAll('*')].map(e => e.shadowRoot).find(s => s && s.querySelector('.gapblock')); r.querySelector('summary.gaphead').focus(); });
  await p.keyboard.press('Enter');
  const opened = await p.evaluate(() => { const r = [...document.querySelectorAll('*')].map(e => e.shadowRoot).find(s => s && s.querySelector('.gapblock')); const d = r.querySelector('details.gapwhy'); return d.open && d.querySelector('.gapask').checkVisibility() && /draw the left panel/.test(d.querySelector('.gapask').innerText); });
  check('Enter on the summary opens the instruction (a real button by keyboard)', opened);
  await p.screenshot({ path: `${SHOTS}/${process.env.BUBBLE_PHASE || 'after'}-panel-instruction-open.png` });
  // a rewrite done elsewhere (the Hub): the record changes and the companion says so; the open drawer follows without a reload
  const rec2 = JSON.parse(fs.readFileSync(f, 'utf8')); rec2.threads[0].msgs[0].gaps[0].text = 'The rewritten passage, new words.'; fs.writeFileSync(f, JSON.stringify(rec2));
  await fetch(BASE + '/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: docUrl, thread_id: rec2.threads[0].id, text: 'A later word.' }) });
  const followed = await until(async () => p.evaluate(() => { const r = [...document.querySelectorAll('*')].map(e => e.shadowRoot).find(s => s && s.querySelector('.gapblock')); return r && /The rewritten passage, new words\./.test(r.querySelector('.gapblock').innerText); }), 'the drawer follows the rewrite', 15000).catch(() => false);
  check('a rewrite appears in the open drawer without reloading', followed);
  await p.screenshot({ path: `${SHOTS}/drawer-hub-rewritten.png` });

  // ---- the floating bubble beside the passage: the same card as the panel's -----------------------------------------------------------
  await sw.evaluate(async () => { await chrome.storage.local.set({ 'bfp:bubbles': 'bubbles' }); });
  const shotName = n => `${SHOTS}/${process.env.BUBBLE_PHASE || 'after'}-${n}.png`;
  const readBubble = p2 => p2.evaluate(() => { const r = [...document.querySelectorAll('*')].map(e => e.shadowRoot).find(s => s && s.querySelector('.bubble')); const b = r && r.querySelector('.bubble'); if (!b) return null;
    const g = b.querySelector('.gapblock'); return { blocks: b.querySelectorAll('.gapblock').length, text: b.innerText, asked: g && (g.querySelector('.gapask') || {}).textContent, strong: g && (g.querySelector('strong') || {}).textContent, pics: b.querySelectorAll('img.gappic-img').length, frames: b.querySelectorAll('iframe.figframe').length,
      acts: [...b.querySelectorAll('.gapbtn')].map(x => x.textContent), raw: /\/tk-codex/.test(b.innerText), closed: !!(b.querySelector('details.gapwhy') && !b.querySelector('details.gapwhy').open), linkEm: g && (g.querySelector('a em') || {}).textContent }; });
  async function bubbleFlow(p2, docUrl2, label, clickAt) {
    { const f0 = pageFile(docUrl2); const r0 = JSON.parse(fs.readFileSync(f0, 'utf8')); r0.threads[0].msgs[0].gaps[0].text = PASS; fs.writeFileSync(f0, JSON.stringify(r0)); }
    await p2.reload(); await p2.waitForTimeout(2500);
    await p2.mouse.click(clickAt[0], clickAt[1]);
    await p2.waitForTimeout(1500); if (process.env.DBG) { await p2.screenshot({ path: `${SHOTS}/dbg-${label}-click.png` }); console.log('DBG', await p2.evaluate(() => [...document.querySelectorAll('*')].map(e => e.shadowRoot).filter(Boolean).map(s => [s.querySelectorAll('.bubble').length, !!s.querySelector('.panel.open, .drawer.open')]))); }
    await until(async () => await readBubble(p2), `${label}: the bubble opens`, 15000);
    await p2.waitForTimeout(2500);
    const o = await readBubble(p2);
    console.log('B', label, JSON.stringify(o));
    await p2.screenshot({ path: shotName(`bubble-${label}`) });
    check(`${label} bubble: the passage block is drawn, with the asked line, markdown, a picture and the plot, and no raw /tk line`, o.blocks === 1 && /^draw the left panel$/.test(o.asked || '') && o.strong === 'orchard' && o.pics === 1 && o.frames === 1 && !o.raw && o.closed && o.linkEm === 'The Dynamics of Intelligence Explosions', JSON.stringify(o));
    check(`${label} bubble: the redo/edit buttons the panel has`, o.acts.includes('fill again') && o.acts.includes('edit'), JSON.stringify(o.acts));
    // a rewrite elsewhere: the open bubble follows
    const f2 = pageFile(docUrl2); const rec3 = JSON.parse(fs.readFileSync(f2, 'utf8')); rec3.threads[0].msgs[0].gaps[0].text = `Rewritten for the ${label} bubble.`; fs.writeFileSync(f2, JSON.stringify(rec3));
    await fetch(BASE + '/reply', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: docUrl2, thread_id: rec3.threads[0].id, text: 'A word.' }) });
    const followed = await until(async () => { const x = await readBubble(p2); return x && x.text.includes(`Rewritten for the ${label} bubble.`); }, `${label}: bubble follows`, 15000).catch(() => false);
    check(`${label} bubble: a rewrite done elsewhere appears in the open bubble without reloading`, followed);
    await p2.screenshot({ path: shotName(`bubble-${label}-rewritten`) });
  }
  await p.reload(); await p.waitForFunction(() => window.__BFP_BOOK_SAVED, null, { timeout: 60000 });
  await bubbleFlow(p, docUrl, 'epub', [300, 198]);
  // an ordinary web page
  const w = await ctx.newPage();
  w.on('pageerror', e => console.log('PAGEERROR', String(e.message).slice(0, 200)));
  await w.goto(`${FILES}/page.html`);
  await w.waitForTimeout(2500);
  const webUrl = `${FILES}/page.html`;
  await fetch(BASE + '/thread', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: webUrl, title: 'A page', quote: 'The orchard was quiet', prefix: 'Ordinary page', suffix: ' in the early morning', msg: { text: 'Remark.\n/tk-codex draw the left panel' } }) });
  await until(async () => (await readPage(webUrl)).threads.length === 1, 'web thread');
  await w.waitForTimeout(1000);
  const fw = pageFile(webUrl); const recw = JSON.parse(fs.readFileSync(fw, 'utf8'));
  const tw = recw.threads[0]; tw.via = 'hub-link'; tw.msgs[0].channel = 'hub-link'; tw.msgs[0].provenance = 'owner-typed';
  tw.msgs[0].gaps[0] = { ...tw.msgs[0].gaps[0], mode: 'filled-by-agent', from: 'hub-link', text: PASS, model: 'm', at: new Date().toISOString() };
  fs.writeFileSync(fw, JSON.stringify(recw));
  const at = await w.evaluate(() => { const t = document.querySelector('article p'); const r = document.createRange(); r.setStart(t.firstChild, 0); r.setEnd(t.firstChild, 21); const b = r.getBoundingClientRect(); return [b.left + 70, b.top + b.height / 2]; });
  await w.close(); const w2 = await ctx.newPage(); w2.on('pageerror', e => console.log('PAGEERROR', String(e.message).slice(0, 200))); await w2.goto(`${FILES}/page.html`); await w2.waitForTimeout(2500);
  await bubbleFlow(w2, webUrl, 'web', at);
} catch (e) { console.log('ERR', e.stack); results.push(['error', false]); }
await ctx.close(); files.close(); cleanup();
await new Promise(r => { srv.proc.once('exit', r); srv.proc.kill(); });
const bad = results.filter(r => !r[1]);
console.log(`viewer-gaps-browser: ${results.length - bad.length} passed, ${bad.length} failed`);
process.exit(bad.length ? 1 : 0);
