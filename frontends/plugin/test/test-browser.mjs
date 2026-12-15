// The headless browser the browser tests drive, chosen in ONE place. In this order and no other:
//   1. BFP_TEST_BROWSER, when it is set to a file that exists (a deliberate choice);
//   2. Playwright's own "Chrome for Testing" in the Playwright cache (the newest chromium-<n> there): PLAYWRIGHT_BROWSERS_PATH, else the cache folder of the platform;
//   3. nothing: the browser tests are skipped, with `skipWhy` saying how to get one.
// Never an installed Brave or Google Chrome (a headless run of the owner's own browser shows in their Dock and can touch their profile), and each test makes its own throwaway profile.
//
//   import { browserPath, skipWhy } from '../browser-path.mjs';   // browserPath: a path, or ''; skipWhy: false, or the words to skip with
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const isFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/** The binary inside one Playwright `chromium-<n>` folder, or ''. */
function binaryIn(dir) {
  const sub = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
  for (const e of sub(dir).filter((x) => /^chrome-/.test(x))) {
    for (const p of [path.join(dir, e, 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'), path.join(dir, e, 'chrome'), path.join(dir, e, 'chrome.exe')]) if (isFile(p)) return p;
  }
  return '';
}

/** Playwright's Chrome for Testing, newest first found in `cache`, or ''. */
export function chromeForTesting(cache) {
  let names = [];
  try { names = fs.readdirSync(cache); } catch { return ''; }
  const found = names.map((n) => /^chromium-(\d+)$/.exec(n)).filter(Boolean).sort((a, b) => Number(b[1]) - Number(a[1]));
  for (const m of found) { const b = binaryIn(path.join(cache, m[0])); if (b) return b; }
  return '';
}

export function chooseBrowser(env = process.env, home = os.homedir(), platform = process.platform) {
  if (env.BFP_TEST_BROWSER && isFile(env.BFP_TEST_BROWSER)) return env.BFP_TEST_BROWSER;
  const cache = env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== '0' ? env.PLAYWRIGHT_BROWSERS_PATH
    : platform === 'darwin' ? path.join(home, 'Library', 'Caches', 'ms-playwright') : path.join(home, '.cache', 'ms-playwright');
  return chromeForTesting(cache);
}

export const browserPath = chooseBrowser();
export const skipWhy = browserPath ? false : 'no headless browser: set BFP_TEST_BROWSER to a Chrome for Testing binary, or install one with `npx playwright install chromium`';
