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
  assert.ok(!at(r).includes('stare')); assert.match(placeSay(r), /longest reliable run/);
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
