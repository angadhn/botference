// A part's footnotes (clippings.mjs footnotesFor): the notes its marks refer to, read from the whole essay, beside the part.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { footnotesFor, FOOTNOTE_LIMITS, clippingText, NOTE_SCAN_MODES, NOTE_SCAN_MOVES } from '../clippings.mjs';

const BODY = ['## One', '', 'A claim.[^1] Another[^b] and the first again.[^1]', '', '## Two', '', 'A later claim.[^2] One never written.[^9]', '',
  '[^1]: The first note, with a [link](https://example.com/a).', '', '[^b]: A named note', 'on two lines.', '', '[^2]: The second note.'].join('\n');
const ONE = '## One\n\nA claim.[^1] Another[^b] and the first again.[^1]';
const TWO = '## Two\n\nA later claim.[^2] One never written.[^9]\n\n[^1]: The first note, with a [link](https://example.com/a).\n\n[^b]: A named note\non two lines.\n\n[^2]: The second note.';

test('a part gets the notes it marks, once each, in the order of first use, with their own markdown', () => {
  assert.deepEqual(footnotesFor(ONE, BODY), [
    { label: '1', markdown: 'The first note, with a [link](https://example.com/a).' },
    { label: 'b', markdown: 'A named note on two lines.' }]);
});

test('a note written in the part itself is not repeated; a mark with no note anywhere gives nothing', () => {
  assert.deepEqual(footnotesFor(TWO, BODY), []);
  assert.deepEqual(footnotesFor('Only this.[^9]', BODY), []);
  assert.deepEqual(footnotesFor('No marks here.', BODY), []);
  assert.deepEqual(footnotesFor('', ''), []);
});

test('bounded: a label of plain characters only, a note cut at its limit, a part\'s notes at most the limit', () => {
  assert.deepEqual(footnotesFor('x[^a b] y[^<i>]', '[^a b]: no\n\n[^<i>]: no'), [], 'only letters, digits, _ and - make a label');
  const long = footnotesFor('x[^1]', `[^1]: ${'y'.repeat(FOOTNOTE_LIMITS.noteChars + 50)}`);
  assert.equal(long[0].markdown.length, FOOTNOTE_LIMITS.noteChars);
  const many = Array.from({ length: FOOTNOTE_LIMITS.notes + 20 }, (_, i) => i + 1);
  const got = footnotesFor(many.map((n) => `[^${n}]`).join(' '), many.map((n) => `[^${n}]: note ${n}`).join('\n\n'));
  assert.equal(got.length, FOOTNOTE_LIMITS.notes);
});

test('the first definition of a label wins; a definition line is never read as a mark', () => {
  assert.deepEqual(footnotesFor('x[^1]', '[^1]: first\n\n[^1]: second'), [{ label: '1', markdown: 'first' }]);
  assert.deepEqual(footnotesFor('[^1]: a note that names [^2] inside', '[^2]: other'), [], 'a part that is only a definition marks nothing');
});

test('the part\'s plain text is untouched by any of this (what a quote is checked against)', () => {
  assert.equal(clippingText(ONE), 'One\n\nA claim. Another and the first again.');
});

test('code is not the essay\'s writing: a mark or a note inside a fence or a code span is not read; a note\'s indented later paragraph is kept', () => {
  const body = 'Text.[^1] A pattern `[^a]` in code.\n\n```\n[^1]: not the note\nx = y[^2]\n```\n\n[^1]: The note.\n\n    Its second paragraph.\n\nAn ordinary paragraph.\n[^2]: Two.\n[^a]: Never asked for.';
  assert.deepEqual(footnotesFor('Text.[^1] A pattern `[^a]` in code.\n\n```\nx = y[^2]\n```', body), [{ label: '1', markdown: 'The note. Its second paragraph.' }]);
});

test('notes written on consecutive lines are each their own', () => {
  assert.deepEqual(footnotesFor('A.[^1] B.[^2]', 'A.[^1] B.[^2]\n\n[^1]: One.\n[^2]: Two.\n[^3]: Three.'), [{ label: '1', markdown: 'One.' }, { label: '2', markdown: 'Two.' }]);
});

test('a fence is closed only by its own character, at least as long: other fence lines inside it are code', () => {
  const body = 'Before.[^1]\n\n```\n~~~\nstill code [^9]\n```\n\nBetween.[^2]\n\n````\n```\n[^2]: not the note\n```\n````\n\nAfter.[^3]\n\n[^1]: One.\n[^2]: Two.\n[^3]: Three.\n[^9]: Nine.';
  assert.deepEqual(footnotesFor(body, body), []);
  assert.deepEqual(footnotesFor(body.slice(0, body.indexOf('[^1]: One.')), body).map((n) => [n.label, n.markdown]), [['1', 'One.'], ['2', 'Two.'], ['3', 'Three.']]);
});

test('the scan\'s modes are one list, and every move named is between two of them', () => {
  assert.deepEqual(Object.keys(NOTE_SCAN_MOVES).sort(), [...NOTE_SCAN_MODES].sort());
  for (const to of Object.values(NOTE_SCAN_MOVES).flat()) assert.ok(NOTE_SCAN_MODES.includes(to));
});
