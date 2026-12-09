// clip-split.test.mjs — how a clipping is split into parts (clippings.mjs splitOf): by the essay's own sections, one continuous page when there are none,
// the three kinds of section mark, and places and bookmarks made under the old size split landing on the same words under the new one. Synthetic text only.
//
//   node --test test/clip-split.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.BOTFERENCE_PROJECT_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'bfp-split-'));
const store = await import('../store.mjs');
const C = await import('../clippings.mjs');
const L = await import('../hub-library.mjs');

const para = (n, tag = 'Filler') => Array.from({ length: n }, (_, i) => `${tag} ${i + 1} about the harbour and the tide.`).join('\n\n');
const kinds = body => { const s = C.splitOf(body); return [s.split, s.source, s.parts.map(p => p.title)]; };

test('the named lists, and the choice is made in one function', () => {
  assert.deepEqual([...C.SPLITS], ['sections', 'continuous']);
  assert.deepEqual([...C.HEADING_SOURCES], ['element', 'numbered-line', 'bold-line']);
});

test('real headings: the highest level that occurs more than once is the section, a single page title is ignored, subsections are the next level down, an opening part comes first, small neighbours are not merged', () => {
  const body = `# The Page Title\n\nOpening words here.\n\n## One\n\n${para(1)}\n\n### One A\n\n${para(1)}\n\n### One B\n\n${para(1)}\n\n## Two\n\n${para(1)}\n\n## Three\n\nshort.`;
  const sp = C.splitOf(body);
  assert.deepEqual([sp.split, sp.source], ['sections', 'element']);
  assert.deepEqual(sp.parts.map(p => p.title), ['Opening', 'One', 'Two', 'Three']);
  assert.ok(sp.parts[0].md.includes('The Page Title'));
  assert.deepEqual(C.contentsOf(sp).map(e => [e.t, e.p, e.subs.map(s => s.t)]), [['Opening', 1, []], ['One', 2, ['One A', 'One B']], ['Two', 3, []], ['Three', 4, []]]);
  // a skipped level (## then ####) still has no subsections of its own to show; a heading inside a code fence is not one
  assert.deepEqual(kinds(`## A\n\n\`\`\`\n## not\n\`\`\`\n\n${para(1)}\n\n## B\n\nx`)[2], ['A', 'B']);
});

test('a section too big for one part is cut by size inside itself, labelled "Title, part 2"; the others stay whole', () => {
  const huge = Array.from({ length: 900 }, (_, i) => `Huge paragraph ${i} ${'word '.repeat(12)}`).join('\n\n');
  const sp = C.splitOf(`## Big\n\n${huge}\n\n## Small\n\nsmall text`);
  const titles = sp.parts.map(p => p.title);
  assert.equal(titles[0], 'Big'); assert.ok(titles.includes('Big, part 2')); assert.equal(titles[titles.length - 1], 'Small');
  assert.deepEqual(C.contentsOf(sp).map(e => e.t), ['Big', 'Small'], 'the contents list the section once');
});

test('no usable marks: one continuous page, never cut by size; no contents', () => {
  const body = para(3000);
  const sp = C.splitOf(body);
  assert.deepEqual([sp.split, sp.parts.length], ['continuous', 1]);
  assert.deepEqual(C.contentsOf(sp), []);
  assert.deepEqual(kinds(`# Only a title\n\n${para(3)}`)[0], 'continuous');
});

test('numeral lines: bold numerals alone; numeral plus a title; arabic; contents read the numeral and the first words', () => {
  const bold = C.splitOf(`Intro.\n\n**I.**\n\n${para(3)}\n\n**II.**\n\n${para(3)}\n\n**III.**\n\n${para(3)}`);
  assert.deepEqual([bold.split, bold.source], ['sections', 'numbered-line']);
  assert.deepEqual(C.contentsOf(bold).map(e => e.t.split(' ')[0]), ['Opening', 'I', 'II', 'III']);
  assert.match(C.contentsOf(bold)[1].t, /^I · Filler 1 about the harbour/);
  assert.deepEqual(kinds(`Intro.\n\nI. The Gods\n\n${para(3)}\n\nII. The Market\n\n${para(3)}`)[2], ['Opening', 'I. The Gods', 'II. The Market']);
  assert.equal(C.splitOf(`1\n\n${para(3)}\n\n2\n\n${para(3)}`).source, 'numbered-line');
});

test('a lone bold line does not split; numerals out of order do not split; a loose list of numbered items does not split; a bold line in a list, quote or table does not count', () => {
  assert.equal(kinds(`Intro.\n\n**Warning**\n\n${para(5)}`)[0], 'continuous');
  assert.equal(kinds(`Intro.\n\nII.\n\n${para(3)}\n\nI.\n\n${para(3)}\n\nIII.\n\n${para(3)}`)[0], 'continuous');
  assert.equal(kinds(`Intro.\n\n1. apples\n\n2. pears\n\n3. figs\n\n${para(5)}`)[0], 'continuous');
  assert.equal(kinds(`- **One**\n\n- **Two**\n\n${para(4)}\n\n> **Three**\n\n${para(4)}\n\n| **Four** |\n\n${para(2)}`)[0], 'continuous');
  assert.equal(C.splitOf(`Intro.\n\n**First topic**\n\n${para(3)}\n\n**Second topic**\n\n${para(3)}`).source, 'bold-line', 'two bold lines with text between do split');
});

test('real headings win: numbered lines are ignored when elements make sections', () => {
  const sp = C.splitOf(`## One\n\nI.\n\n${para(3)}\n\nII.\n\n${para(3)}\n\n## Two\n\n${para(2)}`);
  assert.deepEqual([sp.source, sp.parts.map(p => p.title)], ['element', ['One', 'Two']]);
});

// ---- carry-over: a bookmark and a place made under the OLD size split land on the same words under the new split ----
const essay = Array.from({ length: 700 }, (_, i) => (i % 100 === 0 ? `## Section ${i / 100 + 1}\n\n` : '') + `Paragraph ${i + 1} says something invented about lamps and harbours number ${i + 1}. ${'The lamp burned low. '.repeat(8)}`).join('\n\n');
const NOW = { body: essay, splitInfo: C.splitOf(essay) };
const OLD = C.sizeSplitFor(essay);

test('the old size split has a different cut than the sections (so the test means something)', () => {
  assert.notEqual(OLD.parts.length, NOW.splitInfo.parts.length);
});

test('a bookmark made under the size split (no split field, as it was kept) lands on the same words under the section split', () => {
  const part = 2, text = OLD.parts[part - 1].text, off = text.indexOf('Paragraph', 600);
  const snippet = text.slice(off, off + 120).replace(/\s+/g, ' ').trim();
  const got = C.carryPlace(NOW, { section: part, offset: off, snippet, label: '' });
  assert.equal(got.lost, false);
  const now = NOW.splitInfo.parts[got.section - 1].text.slice(got.offset, got.offset + 120).replace(/\s+/g, ' ').trim();
  assert.equal(now, snippet, 'the same words');
  assert.notDeepEqual([got.section, got.offset], [part, off], 'it moved');
});

test('through the library store: legacy bookmarks are listed carried; a new one is kept by whole offset and survives the essay being re-split; one that cannot be found stays listed as lost', () => {
  const CLIP = 'bbbbbbbbbbbbbbbb';
  let cur = NOW;
  const clips = { live: id => id === CLIP, page: (id, n) => (cur.splitInfo.parts[n - 1] || {}).text ?? null, whole: (id, n, o) => C.wholeOf(cur.splitInfo, n, o), splitName: () => cur.splitInfo.split, carry: (id, b) => C.carryPlace(cur, b) };
  const lib = L.createLibrary({ store, clips });
  const file = path.join(store.DIR, 'library-bookmarks.json');
  const text = OLD.parts[1].text, off = text.indexOf('Paragraph', 900);
  const snippet = text.slice(off, off + 120).replace(/\s+/g, ' ').trim();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ [CLIP]: [{ id: 'legacy01', section: 2, offset: off, snippet, label: 'old one', at: 'x' }] }), { mode: 0o600 });
  const a = lib.bookmark(CLIP, { op: 'list' }).bookmarks[0];
  assert.equal(NOW.splitInfo.parts[a.section - 1].text.slice(a.offset, a.offset + 60), snippet.slice(0, 60));
  assert.equal(a.label, 'old one');
  const add = lib.bookmark(CLIP, { op: 'add', id: 'fresh001', section: 3, offset: 10 });
  const kept = JSON.parse(fs.readFileSync(file, 'utf8'))[CLIP].find(b => b.id === 'fresh001');
  assert.equal(kept.split, 'sections'); assert.equal(typeof kept.whole, 'number');
  // the essay is edited so that its text moves and the words of the old one are gone
  const num = /Paragraph (\d+) says/.exec(snippet)[1];
  const edited = essay.replace(new RegExp(`Paragraph ${num} says[^\\n]*`, 'g'), 'Something else entirely.');
  cur = { body: edited, splitInfo: C.splitOf(edited) };
  const lost = lib.bookmark(CLIP, { op: 'list' }).bookmarks;
  assert.equal(lost.length, 2, 'nothing is dropped');
  assert.ok(lost.some(b => b.lost === true && b.id === 'legacy01'), 'the one whose words are gone is marked lost');
});

test('a place the Hub saved under the old size split ({page, p, f}) is turned into the part and offset it is in now, by the same words', () => {
  const part = OLD.parts[3], p = 5, f = 0, paras = part.text.split('\n\n');
  const w = C.placeWhole(NOW, { split: 'size', page: 4, p, f });
  const where = C.partAt(NOW.splitInfo, w);
  const nowText = NOW.splitInfo.parts[where.part - 1].text;
  assert.equal(nowText.slice(where.offset, where.offset + paras[p].length), paras[p]);
  assert.equal(C.placeWhole(NOW, { w: 1234 }), 1234);
  assert.equal(C.placeWhole(NOW, { split: 'size', page: 99, p: 0, f: 0 }), null);
});
