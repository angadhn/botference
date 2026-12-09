// docnotes-drawer.test.mjs — "my notes" in the drawer (drawer.js + docnotes.js): the tick in the box for a NEW comment and the "My notes" line in the panel, for a paper
// and a book; none on an ordinary web page; the tick is the companion's own remembered choice; a comment with it on carries notes:true; one for an agent never does.
// happy-dom, a stub /doc-notes; invented data only.
//
//   node --test test/docnotes-drawer.test.mjs
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const { GlobalWindow } = await import(path.join(here, '..', '..', '..', 'tests', 'node_modules', 'happy-dom', 'lib', 'index.js'));
const w = new GlobalWindow({ url: 'https://example.com/paper' });
// every one of these comes from happy-dom's realm, Event included: the drawer
// dispatches `new Event('input')` into happy-dom's textarea, which refuses a
// Node-realm Event ("parameter 1 is not of type 'Event'")
for (const k of ['window', 'document', 'HTMLElement', 'Node', 'Element', 'DocumentFragment', 'navigator', 'localStorage', 'getComputedStyle', 'requestAnimationFrame', 'MutationObserver', 'Event', 'KeyboardEvent', 'MouseEvent', 'Blob', 'FileReader', 'EventTarget', 'getSelection']) {
  try { globalThis[k] = w[k] ?? w; } catch (_) { Object.defineProperty(globalThis, k, { configurable: true, value: w[k] }); }
}
const require = createRequire(import.meta.url);
const D = require(path.join(here, '..', 'extension', 'drawer.js'));

let pass = 0, fail = 0; const failures = [];
const ok = (name, cond, detail) => { if (cond) pass++; else { fail++; failures.push(name + (detail ? '\n      ' + detail : '')); } };
const tick = (ms = 0) => new Promise(r => setTimeout(r, ms));
const until = async (pred, ms = 2000) => { const t0 = Date.now(); while (!pred()) { if (Date.now() - t0 > ms) return false; await tick(5); } return true; };


const calls = { saved: [], notes: [] };
let companion = { available: true, kind: 'pdf', title: 'Notes on An Invented Paper', add: 'off', exists: false, file: '', entries: 0, pending: 0, refused: 0 };
const made = [];
function make(kind, docNotes = true) {
  // one drawer on the page at a time (happy-dom's activeElement does not survive a focused box being removed)
  for (const old of made) { try { old.host && old.host.remove(); } catch (_) { /* gone */ } }
  made.length = 0;
  const d = D.create({ isTrusted: () => true, cssText: '.panel{}', capabilities: { highlights: true, strike: true },
    onSave: async t => { calls.saved.push(t); return { ok: true, id: 't' + calls.saved.length }; },
    docNotes: docNotes ? { kind, call: async b => {
      calls.notes.push(b);
      if (b.add !== undefined) companion = { ...companion, add: b.add };
      if (b.title !== undefined) companion = { ...companion, title: b.title };
      return { ok: true, status: 200, data: { notes: companion } };
    } } : null });
  made.push(d);
  return d;
}
async function open(d, url) {
  d.setConn(true); d.setAuthor('reader'); d.open('comments');
  d.setPage({ url, title: 'An Invented Paper', threads: [], page_chat: [] });
  await tick(30);
}
const root = d => d.shadow || (d.host && d.host.shadowRoot) || null;
const anchor = { quote: 'a passage of the paper', prefix: '', suffix: '' };

// ---- a paper ----------------------------------------------------------------
{
  const d = make('pdf'); await open(d, 'bfp-pdf://text/aa');
  const line = () => root(d).querySelector('.dnline');
  ok('the line: "My notes: <title>" with no entries yet, in words', await until(() => line() && /My notes: Notes on An Invented Paper\s+— no entries yet/.test(line().textContent)), line() && line().textContent);
  ok('…with Rename', !!line().querySelector('[data-act="doc-notes-rename"]'));
  ok('…and no link while the companion gives no address', !line().querySelector('a'));
  d.beginNew({ ...anchor, mark: 'highlight' }, {});
  const card = () => root(d).querySelector('.card.pending');
  ok('the new comment box is drawn', await until(() => !!card()));
  const tickEl = () => card().querySelector('.dntick input[data-act="doc-notes-add"]');
  ok('the tick is there, worded for a paper', !!tickEl() && /Add to my notes on this paper/.test(card().querySelector('.dntick').textContent));
  ok('…with the short hint about agents', /Questions to agents.*not added/.test(card().querySelector('.dntick').textContent));
  ok('…unticked: the companion says add is off', tickEl().checked === false);
  tickEl().click();
  ok('ticking calls /doc-notes with add on', await until(() => calls.notes.some(b => b.add === 'on')), JSON.stringify(calls.notes));
  ok('…and the tick now shows the companion\'s answer', await until(() => tickEl() && tickEl().checked === true));
  // a comment for nobody, with the tick on, carries notes: true
  const box = () => card().querySelector('textarea');
  box().value = 'My own words.'; box().dispatchEvent(new w.Event('input', { bubbles: true, composed: true }));
  box().dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
  ok('sent with notes: true', await until(() => calls.saved.length === 1) && calls.saved[0].notes === true && calls.saved[0].text === 'My own words.', JSON.stringify(calls.saved[0]));
  // the line follows when the companion has the entry (a stub that now says one entry, one waiting, one not added)
  companion = { ...companion, entries: 1, pending: 1, refused: 2, refused_why: 'a comment addressed to an agent, or not typed by you, is not added to your notes.' };
  ok('the line says one entry in words', await until(() => /one entry/.test(line().textContent)), line().textContent);
  ok('…says a comment is waiting', /One comment is waiting/.test(line().textContent), line().textContent);
  ok('…and that two were not added, with the reason', /Two comments were not added to the notes: a comment addressed to an agent/.test(line().textContent), line().textContent);
  companion = { ...companion, url: 'https://drafts.example.test/b/abc' };
  d.setPage({ url: 'bfp-pdf://text/aa', title: 'An Invented Paper', threads: [], page_chat: [] });
  // (the link shows on the next answer; ask again by ticking off and on)
  d.beginNew({ ...anchor, mark: 'highlight' }, {});
  await until(() => !!card());
  // unticked: no flag
  tickEl().click();
  ok('unticking calls add off', await until(() => calls.notes.filter(b => b.add === 'off').length === 1));
  ok('…the tick is off', await until(() => tickEl() && tickEl().checked === false));
  ok('…and the link to the draft is on the line now', await until(() => line().querySelector('a') && line().querySelector('a').href === 'https://drafts.example.test/b/abc'), line().innerHTML);
  box().value = 'Another remark.'; box().dispatchEvent(new w.Event('input', { bubbles: true, composed: true }));
  box().dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
  ok('unticked: sent without the flag', await until(() => calls.saved.length === 2) && !('notes' in calls.saved[1]), JSON.stringify(calls.saved[1]));
  await tick(30);
  // ticked again, but the comment goes to an agent: never added
  d.beginNew({ ...anchor, mark: 'highlight' }, {});
  await until(() => !!card());
  tickEl().click();
  await until(() => tickEl() && tickEl().checked === true);
  box().value = '@claude what does this mean?'; box().dispatchEvent(new w.Event('input', { bubbles: true, composed: true }));
  ok('while an agent is addressed the tick is greyed', await until(() => tickEl().disabled === true));
  box().dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true }));
  ok('an @ comment is sent without the flag', await until(() => calls.saved.length === 3) && !('notes' in calls.saved[2]), JSON.stringify(calls.saved[2]));
  await tick(30);
  // rename
  const before = calls.notes.length;
  line().querySelector('[data-act="doc-notes-rename"]').click();
  ok('Rename opens a box with the title', await until(() => line().querySelector('input.dntitle') && line().querySelector('input.dntitle').value === 'Notes on An Invented Paper'));
  const ti = () => line().querySelector('input.dntitle');
  ti().value = 'My reading notes'; ti().dispatchEvent(new w.Event('input', { bubbles: true, composed: true }));
  line().querySelector('[data-act="doc-notes-rename-go"]').click();
  ok('Save calls /doc-notes with the title', await until(() => calls.notes.slice(before).some(b => b.title === 'My reading notes')), JSON.stringify(calls.notes.slice(before)));
  ok('…and the line shows the new title', await until(() => line() && /My notes: .*My reading notes/.test(line().textContent)), line() && line().textContent);
}

// ---- a book -----------------------------------------------------------------
{
  companion = { available: true, kind: 'book', title: 'Notes on An Invented Book', add: 'on', exists: true, file: 'x.md', entries: 3, pending: 0, refused: 0 };
  const d = make('book'); await open(d, 'bfp-book://isbn/1');
  ok('a book: the line says three entries in words', await until(() => /My notes: Notes on An Invented Book\s+— three entries/.test((root(d).querySelector('.dnline') || {}).textContent || '')));
  d.beginNew({ ...anchor, mark: 'highlight' }, {});
  const tickBox = () => root(d).querySelector('.card.pending .dntick');
  ok('…and the tick says book, already on (the remembered choice)', await until(() => tickBox() && /Add to my notes on this book/.test(tickBox().textContent) && tickBox().querySelector('input').checked));
}

// ---- an ordinary web page, and a companion with no notes --------------------
{
  const d = make('article', false); await open(d, 'https://example.com/article');
  d.beginNew({ ...anchor, mark: 'highlight' }, {});
  await tick(40);
  ok('an ordinary page: no line, no tick', !root(d).querySelector('.dnline') && !root(d).querySelector('.dntick'));
  companion = { available: false };
  const e = make('pdf'); await open(e, 'bfp-pdf://text/bb');
  e.beginNew({ ...anchor, mark: 'highlight' }, {});
  await tick(40);
  ok('notes not available (no site): no line, no tick', !root(e).querySelector('.dnline') && !root(e).querySelector('.dntick'));
}
console.log(`docnotes-drawer: ${pass} passed, ${fail} failed`);
if (fail) { console.log(failures.map(f => '  ✗ ' + f).join('\n')); process.exit(1); }
process.exit(0);
