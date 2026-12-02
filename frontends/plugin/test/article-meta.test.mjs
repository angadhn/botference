import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const source = fs.readFileSync(new URL('../extension/content.js', import.meta.url), 'utf8');
const fn = source.slice(source.indexOf('  function articleMeta()'), source.indexOf('  function postPage()'));
function read(metas, blocks) {
  const document = {
    querySelector: selector => {
      const key = selector.match(/name="([^"]+)"/)[1];
      return key in metas ? { getAttribute: () => metas[key] } : null;
    },
    querySelectorAll: () => blocks.map(textContent => ({ textContent }))
  };
  return JSON.parse(JSON.stringify(vm.runInNewContext(fn + '\narticleMeta()', { document })));
}
test('article metadata reads author/publication only, including JSON-LD graph authors', () => {
  const graph = JSON.stringify({ '@graph': [{ '@type': 'BlogPosting', headline: 'Essay', author: [{ name: 'Ada' }, { name: 'Bea' }], datePublished: '2026-12-02', dateModified: '2026-12-03' }] });
  assert.deepEqual(read({}, ['bad JSON', graph]), { title: 'Essay', author: 'Ada, Bea', published: '2026-12-02' });
  assert.deepEqual(read({ author: 'Explicit author', 'og:title': 'Explicit title', 'article:published_time': '2026-01-01' }, [graph]), { title: 'Explicit title', author: 'Explicit author', published: '2026-01-01' });
  assert.deepEqual(read({}, [JSON.stringify({ '@type': 'Organization', name: 'Publisher', dateModified: '2026-12-03' })]), { title: '', author: '', published: '' });
});
