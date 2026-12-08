// figure-live-browser.test.mjs — a plot an agent made, drawn LIVE in the Discuss drawer's passage box, in a real Chromium with the real
// extension loaded (no window), against a real companion on a spare port with a throwaway site checkout.
//   BOTFERENCE_PLAYWRIGHT=<dir with node_modules/playwright> PLAYWRIGHT_BROWSERS_PATH=<browsers> node test/figure-live-browser.test.mjs
//   (BOTFERENCE_PLOTS_PYTHON=<a python with plotly> also draws a real plotly page; BF_SHOTS=<dir> keeps the screenshots)
// Skipped (exit 0, said) without Playwright. What it proves: the passage's iframe line becomes a sandboxed frame (allow-scripts, no
// same-origin) holding the plot, the plot's own script runs and answers its slider, the frame is as wide as the box; a host page whose
// policy refuses to frame an extension page gets the link instead; a figure the companion does not have is said plainly.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHarness } from './harness.mjs';
import { makeRig } from './blyg-rig.mjs';

const TEST = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.join(TEST, '..', 'extension');
const pwDir = process.env.BOTFERENCE_PLAYWRIGHT;
if (!pwDir || !fs.existsSync(path.join(pwDir, 'node_modules', 'playwright'))) { console.log('skipped: set BOTFERENCE_PLAYWRIGHT to a folder with node_modules/playwright'); process.exit(0); }
const { chromium } = createRequire(path.join(pwDir, 'x.js'))('playwright');
const SHOTS = process.env.BF_SHOTS || '';
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
const { test, waitFor, tmp, startServer, cleanup, passed, failures } = createHarness({ server: path.join(TEST, '..', 'server.mjs'), tag: 'figlive', waitMs: 30000 });

const rig = makeRig();
const root = tmp('root');
fs.mkdirSync(path.join(root, '.botference', 'plugin'), { recursive: true });
fs.writeFileSync(path.join(root, '.botference', 'plugin', 'config.json'), JSON.stringify({ author: 'owner', blyg_home: rig.home }));

// the plot the "agent" writes: its own script draws a bar and answers a slider (a script that runs is a script that was not blocked)
const PLOT = `<div id="w" style="font:13px sans-serif;padding:8px"><svg id="s" viewBox="0 0 200 40" style="width:100%;height:60px"><rect id="bar" x="0" y="10" width="40" height="20" fill="#2979ff"/></svg>
<label>damping <input id="z" type="range" min="0" max="100" value="20"></label> <output id="o">20</output></div>
<script>document.getElementById('z').addEventListener('input',function(e){var v=+e.target.value;document.getElementById('bar').setAttribute('width',v*2);document.getElementById('o').textContent=v;});
document.getElementById('o').setAttribute('data-ran','yes');</script>`;
const writes = [{ root: rig.top, tree: 'assets/plots', file: 'wave.html', content: PLOT }];
let plotly = '';
if (process.env.BOTFERENCE_PLOTS_PYTHON) {
  plotly = execFileSync(process.env.BOTFERENCE_PLOTS_PYTHON, ['-I', '-c', `import plotly.graph_objects as go
f=go.Figure(go.Scatter(x=[0,1,2,3],y=[1,3,2,4]))
f.update_layout(height=400,sliders=[dict(steps=[dict(method='update',label=str(i),args=[{'y':[[i,3,2,4]]}]) for i in range(5)])])
print(f.to_html(include_plotlyjs=True, full_html=False))`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  writes.push({ root: rig.top, tree: 'assets/plots', file: 'plotly.html', content: plotly });
}
fs.writeFileSync(path.join(root, 'oneshot.jsonl.write'), JSON.stringify(writes));
const ANSWER = 'The figure shows a bar.\n\n<iframe src="/assets/plots/wave-page/wave.html" title="A bar" height="260"></iframe>\n\nMove the slider.'
  + (plotly ? '\n\n<iframe src="/assets/plots/wave-page/plotly.html" title="Plotly" height="460"></iframe>\n\nThen this one.' : '')
  + '\n\n<iframe src="/assets/plots/wave-page/missing.html" title="Missing" height="200"></iframe>';
fs.writeFileSync(path.join(root, 'oneshot.jsonl.answer'), ANSWER);

const srv = await startServer({ root, env: { PLUGIN_BLYG_CHECKS: 'off', PLUGIN_ONESHOT_CMD: JSON.stringify([process.execPath, path.join(TEST, 'oneshot-stub.mjs')]), ONESHOT_LOG: path.join(root, 'oneshot.jsonl'),
  PLUGIN_BRIDGE_CMD: JSON.stringify([process.execPath, path.join(TEST, 'mock-bridge.mjs')]), MOCK_BRIDGE_LOG: path.join(root, 'mock.jsonl') } });

// the pages the drawer is put on: an ordinary one, and one whose own policy refuses every frame
const sites = http.createServer((req, res) => {
  const strict = req.url.startsWith('/strict');
  res.writeHead(200, { 'content-type': 'text/html', ...(strict ? { 'content-security-policy': "frame-src 'none'" } : {}) });
  res.end(`<!doctype html><meta charset="utf-8"><title>Wave Page</title><body style="font:16px sans-serif"><h1>Wave Page</h1><p>${'Words to read. '.repeat(60)}</p></body>`);
}).listen(0, '127.0.0.1');
await new Promise(r => sites.on('listening', r));
const site = `http://127.0.0.1:${sites.address().port}`;

const profile = tmp('profile');
const ctx = await chromium.launchPersistentContext(profile, { channel: 'chromium', headless: true, viewport: { width: 1300, height: 900 },
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`] });
let [sw] = ctx.serviceWorkers();
if (!sw) sw = await ctx.waitForEvent('serviceworker', { timeout: 20000 });
await sw.evaluate(async base => { await chrome.storage.local.set({ 'bfp:companion': base }); }, srv.base);

// the drawer's DOM is a CLOSED shadow root: read it through the DevTools protocol, which pierces it
async function drawerNodes(page) {
  const s = await ctx.newCDPSession(page);
  const { root } = await s.send('DOM.getDocument', { depth: -1, pierce: true });
  const out = [];
  const walk = n => {
    const attrs = {}; for (let i = 0; i < (n.attributes || []).length; i += 2) attrs[n.attributes[i]] = n.attributes[i + 1];
    out.push({ name: (n.nodeName || '').toLowerCase(), attrs, text: n.nodeType === 3 ? n.nodeValue : '' });
    for (const c of [...(n.shadowRoots || []), ...(n.children || []), ...(n.contentDocument ? [n.contentDocument] : [])]) walk(c);
  };
  walk(root); await s.detach();
  return out;
}
const textOf = nodes => nodes.map(n => n.text).join(' ');
// the owner's line, sent by the extension itself (its origin is what makes the line the drawer's: server.mjs channelOf)
const send = (url, text) => sw.evaluate(async ([base, u, t]) => {
  const r = await fetch(base + '/thread', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url: u, title: 'Wave Page', quote: 'Words to read', prefix: '', suffix: '', msg: { text: t } }) });
  return { status: r.status, body: await r.text() };
}, [srv.base, url, text]);
async function openDrawerOn(url) {
  const page = await ctx.newPage();
  await page.goto(url);
  await page.waitForTimeout(800);
  await sw.evaluate(async u => { const [t] = await chrome.tabs.query({ url: u + '*' }); await chrome.tabs.sendMessage(t.id, { t: 'toggle' }); }, url.split('?')[0]);
  return page;
}

await test('a /tk passage that made a plot shows it live in its agent box: a sandboxed script-only frame, the plot\'s own script runs, it answers its slider', async () => {
  const url = `${site}/page`;
  const r = await send(url, 'Plot it.\n/tk-claude plot a bar with a slider');
  assert.equal(r.status, 200, r.body);
  await waitFor(() => fs.existsSync(path.join(rig.top, 'assets/plots/wave-page/wave.html')), 'the plot written by the agent', 30000);
  await new Promise(r2 => setTimeout(r2, 1500));
  const page = await openDrawerOn(url);
  const frame = await waitFor(() => page.frames().find(f => /\/figure\.html$/.test(f.url())), 'the figure frame', 30000);
  await waitFor(async () => (await frame.locator('#o').count()) > 0, 'the plot drawn in the frame', 20000);
  assert.equal(await frame.locator('#o').getAttribute('data-ran'), 'yes', 'the plot\'s own script ran');
  // the slider works: the plot answers its own control
  const w0 = await frame.locator('#bar').getAttribute('width');
  await frame.locator('#z').fill('80');
  assert.equal(await frame.locator('#o').textContent(), '80');
  assert.notEqual(await frame.locator('#bar').getAttribute('width'), w0);
  // the frame element: sandbox allow-scripts and NO same-origin, as wide as the box, the height the passage asked for
  const nodes = await drawerNodes(page);
  const fr = nodes.find(n => n.name === 'iframe' && /figure\.html$/.test(n.attrs.src || ''));
  assert.ok(fr, 'the iframe is in the drawer');
  assert.equal(fr.attrs.sandbox, 'allow-scripts');
  assert.doesNotMatch(fr.attrs.sandbox, /same-origin/);
  const box = await (await frame.frameElement()).boundingBox();
  assert.ok(box.width > 200 && box.width <= 1300, String(box.width));
  assert.ok(Math.abs(box.height - 260) < 4, String(box.height));
  // inside it the page has an opaque origin: no access to the extension's or the page's storage or cookies
  assert.equal(await frame.evaluate(() => { try { return typeof localStorage + ':' + document.cookie; } catch (e) { return 'blocked'; } }), 'blocked');
  // the passage's other figures: a plotly page (when a python with plotly was given) is drawn; a figure the companion does not have is said plainly
  const text = textOf(nodes);
  assert.match(text, /The interactive figure \(assets\/plots\/wave-page\/missing\.html\) is not shown here: no such plot/);
  if (plotly) {
    const pf = await waitFor(() => page.frames().filter(f => /\/figure\.html$/.test(f.url())).find(f => f !== frame), 'the plotly frame', 30000);
    await waitFor(async () => (await pf.locator('.plotly-graph-div .slider-group').count()) > 0, 'plotly drawn', 40000);
  }
  await page.waitForTimeout(1000);
  if (SHOTS) { await page.screenshot({ path: path.join(SHOTS, 'drawer-live-figure.png') }); await frame.locator('body').screenshot({ path: path.join(SHOTS, 'figure-frame-only.png') }).catch(() => {}); }
  await page.close();
});

await test('a host page that forbids every frame (CSP frame-src none) still shows it: the extension\'s own frame is not the page\'s to refuse', async () => {
  const url = `${site}/strict`;
  const r = await send(url, 'Again.\n/tk-claude plot a bar with a slider');
  assert.equal(r.status, 200, r.body);
  await new Promise(r2 => setTimeout(r2, 3000));
  const page = await openDrawerOn(url);
  const frame = await waitFor(() => page.frames().find(f => /\/figure\.html$/.test(f.url())), 'the figure frame on a page with frame-src none', 30000);
  await waitFor(async () => (await frame.locator('#o').count()) > 0, 'the plot drawn', 20000);
  assert.equal(await frame.locator('#o').getAttribute('data-ran'), 'yes');
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, 'drawer-strict-host.png') });
  await page.close();
});

await test('the companion\'s own page for the same plot (the link fallback): sandboxed by its own response, the plot runs, an opaque origin', async () => {
  const tab = await ctx.newPage();
  const resp = await tab.goto(`${srv.base}/figure?path=${encodeURIComponent('assets/plots/wave-page/wave.html')}`);
  assert.match(resp.headers()['content-security-policy'], /^sandbox allow-scripts;/);
  await waitFor(async () => (await tab.locator('#o').count()) > 0, 'the plot in the tab', 15000);
  assert.equal(await tab.locator('#o').getAttribute('data-ran'), 'yes');
  assert.equal(await tab.evaluate(() => { try { return typeof localStorage + document.cookie; } catch (e) { return 'blocked'; } }), 'blocked', 'an opaque origin, from the response\'s own CSP');
  if (SHOTS) await tab.screenshot({ path: path.join(SHOTS, 'figure-link-tab.png') });
  await tab.close();
});

await ctx.close(); sites.close();
cleanup(); rig.done();
console.log(`\n${passed()} passed, ${failures().length} failed`);
if (failures().length) { for (const f of failures()) console.log(`  · ${f}`); process.exit(1); }
process.exit(0);
