import test from 'node:test';
import assert from 'node:assert/strict';
import { chapterOf, chapterLabel, sectionName, shownPlaceLabel, PLACE_LABEL_VERSION } from '../chapter-label.mjs';

test('a chapter takes its number from its own title, never from its place in the EPUB', () => {
  assert.deepEqual(chapterOf('4. The kinetics'), { n: 4, title: 'The kinetics' });
  assert.deepEqual(chapterOf('Chapter 12: Heat'), { n: 12, title: 'Heat' });
  assert.deepEqual(chapterOf('1984: A novel'), { n: 0, title: '1984: A novel' });
  assert.deepEqual(chapterOf('Copyright'), { n: 0, title: 'Copyright' });
  assert.equal(chapterLabel('1. First chapter'), 'ch. 1, First chapter');
  assert.equal(chapterLabel('Preface'), 'Preface');
  assert.equal(chapterLabel('3'), '3');
});
test('a section with no title of its own may say Section N, as a last resort', () => {
  assert.equal(sectionName('', 7), 'Section 7');
  assert.equal(sectionName('The Wall', 7), 'The Wall');
});
test('a place label written before the fix is not shown until the place is written again', () => {
  assert.equal(shownPlaceLabel({ label: 'ch. 3, 1. First chapter' }), '');
  assert.equal(shownPlaceLabel({ label: 'ch. 3' }), '');
  assert.equal(shownPlaceLabel({ label: 'ch. 1, First chapter', lv: PLACE_LABEL_VERSION }), 'ch. 1, First chapter');
  assert.equal(shownPlaceLabel({ label: 'p. 7' }), 'p. 7');
  assert.equal(shownPlaceLabel({ label: 'The kinetics' }), 'The kinetics');
  assert.equal(shownPlaceLabel(null), '');
});
