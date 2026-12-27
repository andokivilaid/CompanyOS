import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const web = createRequire(new URL('../apps/web/package.json', import.meta.url));
const blume = createRequire(web.resolve('blume'));
const epub = createRequire(blume.resolve('epub-gen-memory'));
const svg = createRequire(blume.resolve('svgo'));
const html = createRequire(blume.resolve('node-html-parser'));

for (const [name, consumer] of [['epub', epub], ['svg', svg], ['html', html]]) {
  test(`${name}: CSS selection works with the patched DOM adapter`, () => {
    const select = consumer('css-select');
    const parser = epub('htmlparser2');
    const document = parser.parseDocument('<main><p class="keep">One &amp; two</p><p>Other</p></main>');
    const matches = select.selectAll('main > p.keep:first-child', document);
    assert.equal(matches.length, 1);
    assert.equal(parser.DomUtils.textContent(matches[0]), 'One & two');
    parser.DomUtils.removeElement(matches[0]);
    assert.equal(select.selectAll('p', document).length, 1);
  });
}

test('EPUB generation keeps chapter content and removes images without a source', async () => {
  const buffer = await epub('epub-gen-memory').default(
    { title: 'Dependency check', author: 'Test', verbose: false },
    [{ title: 'Chapter', content: '<h1>Heading</h1><p>Chapter text</p><img alt="missing-source"/>' }],
  );
  const zip = await epub('jszip').loadAsync(buffer);
  const chapters = await Promise.all(Object.values(zip.files)
    .filter((file) => file.name.endsWith('.xhtml'))
    .map((file) => file.async('string')));
  assert.ok(chapters.some((chapter) => chapter.includes('Chapter text')));
  assert.ok(chapters.every((chapter) => !chapter.includes('missing-source')));
});

test('SVG optimization preserves selected content', () => {
  const { data } = blume('svgo').optimize('<svg xmlns="http://www.w3.org/2000/svg"><style>.keep{fill:red}</style><rect class="keep" width="10" height="10"/></svg>');
  assert.match(data, /fill[=:]"?red/);
  assert.match(data, /<path|<rect/);
});

test('HTML parsing exposes selectors and text', () => {
  const document = blume('node-html-parser').parse('<div><p class="keep">Chapter &amp; text</p></div>');
  assert.equal(document.querySelector('div > p.keep').text, 'Chapter & text');
});

test('Mermaid and chart toolkit consumers retain collection operations', () => {
  for (const name of ['mermaid', 'recharts']) {
    const consumer = createRequire(web.resolve(name));
    const toolkit = consumer('es-toolkit');
    assert.deepEqual(toolkit.groupBy([{ group: 'a', value: 1 }], (item) => item.group), {
      a: [{ group: 'a', value: 1 }],
    });
    assert.deepEqual(toolkit.uniq([1, 1, 2]), [1, 2]);
  }
});

test('Tailwind selector consumer preserves escaped class names', () => {
  const tailwind = createRequire(web.resolve('tailwindcss'));
  const parser = tailwind('postcss-selector-parser');
  const classes = [];
  const result = parser((selectors) => selectors.walkClasses((node) => classes.push(node.value)))
    .processSync('.hover\\:bg-red:hover > [data-kind="test"]');
  assert.deepEqual(classes, ['hover:bg-red']);
  assert.equal(result, '.hover\\:bg-red:hover > [data-kind="test"]');
});
