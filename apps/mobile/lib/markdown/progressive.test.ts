import { expect, test } from 'bun:test';
import { FIRST_CHUNK_CHARS, markdownCuts } from './progressive';

test('a short text is one part', () => {
  expect(markdownCuts('# A\n\nb')).toEqual([6]);
  expect(markdownCuts('')).toEqual([0]);
});

test('a long text is cut between blocks, never inside a code fence, and ends whole', () => {
  const fence = `\`\`\`ts\n${'const a = 1;\n\n'.repeat(400)}\`\`\`\n\n`;
  const text = `${'A paragraph of words.\n\n'.repeat(60)}${fence}${'More words here.\n\n'.repeat(900)}`;
  const cuts = markdownCuts(text);
  expect(cuts.length).toBeGreaterThan(2);
  expect(cuts.at(-1)).toBe(text.length);
  const from = text.indexOf('```');
  const to = text.lastIndexOf('```') + 3;
  for (const cut of cuts) expect(cut <= from || cut >= to).toBe(true);
  expect(cuts[0]).toBeGreaterThanOrEqual(FIRST_CHUNK_CHARS);
});
