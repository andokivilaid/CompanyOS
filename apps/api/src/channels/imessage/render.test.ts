import { describe, expect, test } from 'bun:test';
import { imessagePlainText, splitForImessage } from './render';

const URL = 'https://app.example.test/workspaces/w/agent/b';

describe('imessagePlainText', () => {
  test('bold, headings, links and fences are stripped', () => {
    const md = [
      '# Title',
      '',
      'This is **bold** and `code`, see [the docs](https://docs.example.test/a).',
      '',
      '```ts',
      'const x = 1;',
      '```',
    ].join('\n');
    expect(imessagePlainText(md)).toBe(
      ['Title', '', 'This is bold and code, see the docs (https://docs.example.test/a).', '', 'const x = 1;'].join('\n'),
    );
  });

  test('a link whose words are its URL keeps one copy', () => {
    expect(imessagePlainText('[https://a.example.test](https://a.example.test)')).toBe('https://a.example.test');
  });
});

/** `n` characters of words separated by spaces, cut at a word end. */
function words(n: number): string {
  return 'lorem ipsum dolor sit amet '.repeat(Math.ceil(n / 27)).slice(0, n).trim();
}

describe('splitForImessage', () => {
  test('a short answer is one text', () => {
    expect(splitForImessage('hello', { moreUrl: URL })).toEqual(['hello']);
  });

  test('4,500 characters become 3 texts of at most 2,000', () => {
    const chunks = splitForImessage(words(4500), { moreUrl: URL });
    expect(chunks).toHaveLength(3);
    for (const chunk of chunks) expect(chunk.length).toBeLessThanOrEqual(2000);
    expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(words(4500).replace(/\s+/g, ' '));
  });

  test('over 6,000 characters: 2 texts, then the link to the rest', () => {
    const chunks = splitForImessage(words(6500), { moreUrl: URL });
    expect(chunks).toHaveLength(3);
    expect(chunks[0]!.length).toBeLessThanOrEqual(2000);
    expect(chunks[1]!.length).toBeLessThanOrEqual(2000);
    expect(chunks[2]!.endsWith(URL)).toBe(true);
  });

  test('a paragraph boundary is preferred over a word boundary', () => {
    const text = `${'a '.repeat(600).trim()}\n\n${'b '.repeat(600).trim()}`;
    const chunks = splitForImessage(text, { moreUrl: URL, maxChars: 1500 });
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.endsWith('a')).toBe(true);
    expect(chunks[1]!.startsWith('b')).toBe(true);
  });
});
