// place-passage.test.mjs — where a passage the owner pointed at sits in a book's text (place-passage.mjs): as written, ignoring line-break hyphens, ligatures and
// quote marks, by the longest reliable run when a word was misread, and not at all when nothing reliable matches. Invented text.
//
//   node --test test/place-passage.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { placePassage, placeSay, PLACE_METHODS } from '../place-passage.mjs';

const TEXT = 'The harbour fishermen never trusted the ﬁrst tide of autumn because it brought in the cold-\nwater herring and nothing else. She said, “The sea keeps its own accounts”, and nobody argued.\nThe keeper counted every step of the spiral stair each evening before he lit the lamp.';
const at = r => TEXT.slice(r.start, r.end);

test('the methods are one list, and each is said in words', () => {
  assert.deepEqual(PLACE_METHODS, ['exact', 'folded', 'run']);
  assert.match(placeSay({ ok: true, method: 'exact' }), /as written/);
  assert.match(placeSay({ ok: false, why: 'ambiguous' }), /more than once/);
});
test('as written, and across a newline and curly quotes the extension already treats alike', () => {
  const r = placePassage(TEXT, 'She said, "The sea keeps its own accounts", and nobody argued.');
  assert.equal(r.ok, true); assert.ok(['exact', 'folded'].includes(r.method)); assert.match(at(r), /^She said/);
});
test('a line-break hyphen and a ligature are set aside, and the span is the book\'s own words', () => {
  const r = placePassage(TEXT, 'never trusted the first tide of autumn because it brought in the cold water herring');
  assert.deepEqual([r.ok, r.method], [true, 'folded']);
  assert.match(at(r), /ﬁrst tide of autumn because it brought in the cold-\nwater herring/);
});
test('a misread word: the longest reliable run is placed, and how much of the passage it covers is said', () => {
  const r = placePassage(TEXT, 'The keeper counted every step of the spiral stare each evening before he lit the lamp.');
  assert.deepEqual([r.ok, r.method], [true, 'run']);
  assert.ok(!at(r).includes('stare')); assert.match(placeSay(r), /placed on \d+ of \d+ words/);
  assert.deepEqual(r.words, { used: 15, of: 16 });
});
test('nothing reliable: not found; an empty passage is refused', () => {
  assert.equal(placePassage(TEXT, 'Nothing like any of this exists in the text at all.').why, 'not-found');
  assert.equal(placePassage(TEXT, '   ').why, 'empty');
  assert.equal(placePassage('', 'anything at all here').ok, false);
});
test('a run that occurs twice names no place', () => {
  const twice = 'Nobody counted the boats that year. Then nobody counted the boats that year again.';
  assert.equal(placePassage(twice, 'Nobody counted the boats that year, said somebody who was there').ok, false);
});

// ---- the reviewer's findings: wrong is worse than unplaced ----------------------------------------------------------------------------------------
const BOOK1 = 'Chapter one. The weather turned. On the other hand, it was not at all clear what had happened to the boats. Later the gulls came back.';
test('a passage that is not in the book is not placed on a generic stretch of it (12 of 18 words is not most of them)', () => {
  const r = placePassage(BOOK1, 'Marriage was a bargain; on the other hand, it was not at all clear who had won it in the end.');
  assert.deepEqual([r.ok, r.why], [false, 'not-found']);
});
test('a run is accepted only when it holds at least three quarters of the passage, the missing words at ONE spot', () => {
  const text = 'Before the storm the keeper climbed the stair and counted the steps one by one, and then he lit the great lamp that guided the boats safely past the rocks.';
  const mid = placePassage(text, 'the keeper climbed the stair and counted the steps one by one, and thcn he lit the great lamp that guided the boats safely');
  assert.deepEqual([mid.ok, mid.method, mid.words], [true, 'run', { used: 23, of: 24 }]);
  assert.ok(text.slice(mid.start, mid.end).includes('then'), 'the text\'s own word stands where the misread one was');
  assert.equal(placePassage(text, 'the keeper climbed the stair and counted the steps, then nothing like the rest of this sentence appears in the book at all, ever').ok, false);
});
test('the whole book is searched for the whole passage first: a wrong chapter hint cannot place a piece of it elsewhere', () => {
  const ch1 = 'On the other hand, it was not at all clear what the gulls wanted from the boats.';
  const ch2 = 'The keeper said that on the other hand, it was not at all clear who had lit the lamp that night.';
  const text = `${ch1}\n${ch2}`;
  const r = placePassage(text, ch2, { within: [{ start: 0, end: ch1.length }] });
  assert.deepEqual([r.ok, r.method], [true, 'exact']);
  assert.equal(text.slice(r.start, r.end), ch2, 'in chapter two, though chapter one was named');
});
test('the chapter only chooses between repeats; where it leaves more than one, or none, the passage is ambiguous', () => {
  const a = 'Nobody counted the boats that year.', text = `${a} Then rain. ${a}`;
  const second = { start: a.length + ' Then rain. '.length, end: text.length };
  const r = placePassage(text, a, { within: [second] });
  assert.deepEqual([r.ok, r.chose, r.start], [true, 'chapter', second.start]);
  assert.equal(placePassage(text, a).why, 'ambiguous');
  assert.equal(placePassage(text, a, { within: [{ start: 0, end: text.length }] }).why, 'ambiguous');
  assert.equal(placePassage(text, a, { within: [] }).why, 'ambiguous');
});
test('a match does not begin or end inside a longer word', () => {
  const text = 'In the morning she said that it was nothing at all, and went back to sleep.';
  assert.equal(placePassage(text, 'he said that it was').ok, false, 'exact: "he" is the end of "she"');
  assert.equal(placePassage(text, 'orning she said that it was nothing').ok, false);
  assert.equal(placePassage(text, 'she said that it was nothing at all').method, 'exact');
});
test('a folded match does not join two sentences the passage keeps apart', () => {
  const text = 'They sailed for the island. Of war there was no talk; of peace, less.';
  assert.equal(placePassage(text, 'island of war there was').ok, false);
  assert.equal(placePassage(text, 'for the island. Of war there was no talk').ok, true);
});
