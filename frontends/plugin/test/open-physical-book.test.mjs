// The drawer's pages list opens a page by its address (extension/background.js openPage). A book on the owner's disk cannot be opened from there (the answer says
// to open the .epub); a book held on PAPER has no file at all, so that answer would send the owner looking for one. It says where the notes are instead.
//
//   node --test test/open-physical-book.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'extension', 'background.js'), 'utf8');
const from = src.indexOf('async function openPage(rawUrl) {'), to = src.indexOf("  if (!/^https?:/i.test(target)) return { ok: false, error: 'open-page needs an http(s) url' };", from);
const openPage = new Function(`${src.slice(from, to)} return null; }; return openPage;`)();

test('a book on disk says to open the .epub; a book held on paper does not', async () => {
  const disk = await openPage(`bfp-book://id/${'a'.repeat(64)}`);
  assert.match(disk.error, /open the \.epub/);
  const paper = await openPage(`bfp-book://physical/${'b'.repeat(24)}`);
  assert.equal(paper.ok, false);
  assert.doesNotMatch(paper.error, /\.epub/);
  assert.match(paper.error, /paper.*Library/);
});
