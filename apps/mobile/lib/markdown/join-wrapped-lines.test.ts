import { expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { joinWrappedLines as join } from './join-wrapped-lines';

// The markdown-it build react-native-markdown-display parses with.
const rendererRequire = createRequire(createRequire(import.meta.url).resolve('react-native-markdown-display/package.json'));
const md = rendererRequire('markdown-it')({ typographer: true });
const joinWrappedLines = (text: string) => join(text, md);

test('a paragraph and a list item wrapped by hand read as one line', () => {
  expect(joinWrappedLines('It hands\neach task to\nan agent.\n\n- one\n  two\n- three')).toBe(
    'It hands each task to an agent.\n\n- one two\n- three'
  );
});

test('code, tables, quotes and forced breaks keep their lines', () => {
  for (const text of ['```\na\nb\n```', '| a | b |\n| - | - |\n| 1 | 2 |', '> a\n> b', 'a  \nb', 'a\\\nb', '    x\n    y', '# T\n\ntext\n']) {
    expect(joinWrappedLines(text)).toBe(text);
  }
});

test('a 1 MB file joins without a stall', () => {
  const text = 'some words here\nand more words\n\n'.repeat(30_000);
  const start = performance.now();
  expect(joinWrappedLines(text).startsWith('some words here and more words\n\n')).toBe(true);
  expect(performance.now() - start).toBeLessThan(3000);
});
