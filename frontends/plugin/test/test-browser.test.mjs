// test-browser.mjs is the one place the browser tests choose a browser: BFP_TEST_BROWSER if a file, else the newest Playwright Chrome for Testing, else none.
// No test file names an installed Brave or Chrome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chooseBrowser, chromeForTesting } from './test-browser.mjs';

const mkHome = () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-tb-'));
  for (const n of ['1100', '1255']) {
    const d = path.join(home, 'Library', 'Caches', 'ms-playwright', `chromium-${n}`, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS');
    fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'Google Chrome for Testing'), 'x');
  }
  return home;
};
test('the newest Chrome for Testing; a named cache is the one looked in; none found is none', () => {
  const home = mkHome();
  assert.match(chooseBrowser({}, home, 'darwin'), /chromium-1255.*Google Chrome for Testing$/);
  assert.equal(chooseBrowser({ PLAYWRIGHT_BROWSERS_PATH: path.join(home, 'elsewhere') }, home, 'darwin'), '');
  assert.equal(chromeForTesting(path.join(home, 'nothing')), '');
});
test('BFP_TEST_BROWSER wins when it is a file, and is ignored when it is not', () => {
  const home = mkHome(); const mine = path.join(home, 'mine'); fs.writeFileSync(mine, 'x');
  assert.equal(chooseBrowser({ BFP_TEST_BROWSER: mine }, home, 'darwin'), mine);
  assert.match(chooseBrowser({ BFP_TEST_BROWSER: path.join(home, 'no') }, home, 'darwin'), /chromium-1255/);
});
test('no test file names an installed browser or picks its own (the plugin\'s tests, and the repo\'s tests/ folder)', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const dir of [here, path.join(here, '..', '..', '..', 'tests')]) {
    for (const f of fs.readdirSync(dir).filter(x => x.endsWith('.mjs') && !/^test-browser(\.test)?\.mjs$/.test(x))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
      assert.ok(!/Brave Browser|Google Chrome\.app|\/usr\/bin\/(google-chrome|chromium)|findChrome\(|chromePresent|'google-chrome'/.test(src), `${path.basename(dir)}/${f} names a browser`);
    }
  }
});
