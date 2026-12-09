// ONE place that says how a book's chapter is named to the owner (the Hub's reader, its Library list, the citation under a quoted passage, the
// notes). A chapter is named by its OWN title; a number is shown only when the title starts with one ("4. The kinetics" → ch. 4). The number a
// section carries in the snapshot (`n`, `ch`, a comment's `chapter_no`) is the file's place in the EPUB, where the cover and front matter count, and
// is never shown as a chapter. A section with no title of its own may say "Section N" as a last resort (sectionName).
const oneLine = v => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
const plain = v => oneLine(v).replace(/[\\[\]*_`<>{}|!#$&~]/g, ' ').replace(/\s+/g, ' ').trim();

/** A chapter's own number and its words, from its title: "4. The kinetics" → { n: 4, title: 'The kinetics' }; "Chapter 4: The kinetics" the same; a title with
 *  no number of its own → { n: 0, title }. A number is 1 to 3 digits then a dot, colon or bracket (so "1984: A novel" and "2001" are not chapters). */
export function chapterOf(section) { return splitTitle(plain(section)); }
function splitTitle(t) {
  const m = /^(?:(?:chapter|ch\.?)\s+)?(\d{1,3})\s*[.:)](?!\d)\s*(.*)$/i.exec(t);
  if (!m || Number(m[1]) < 1) return { n: 0, title: t };
  return { n: Number(m[1]), title: m[2].trim() };
}

/** "ch. 4, The kinetics" when the title starts with a number, else the title alone, cut to `max` characters. */
export function chapterLabel(title, max = 60) {
  const { n, title: words } = splitTitle(oneLine(title));
  return (n ? [`ch. ${n}`, words].filter(Boolean).join(', ') : words).slice(0, max);
}

/** The label of a section that may have no title: its title, else "Section N" (the last resort). */
export const sectionName = (title, n) => oneLine(title) || `Section ${n}`;

/** The label a stored place may show. A place written before this module named a chapter by its OWN number (`lv` 2 marks one written since) may say "ch. 3, ..."
 *  where 3 was the file's position, so such a label is not shown until the next move of the place rewrites it; a page label ("p. 7") is always fine. */
export const PLACE_LABEL_VERSION = 2;
export function shownPlaceLabel(entry) {
  const label = String((entry && entry.label) ?? '');
  return entry && entry.lv === PLACE_LABEL_VERSION || !/^ch\. \d+(?:,|$)/.test(label) ? label : '';
}
