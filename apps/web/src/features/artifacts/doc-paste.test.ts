import { describe, expect, test } from 'bun:test';

import { pasteAsMarkdown } from './doc-paste';

describe('pasteAsMarkdown', () => {
  test('a Markdown note pastes as blocks, even beside an HTML copy with only bold', () => {
    const text = '## Page notes\n\n**Viewport:** 1496×899\n\n### 1. A list item\n';
    expect(pasteAsMarkdown(text, '')).toBe(true);
    expect(pasteAsMarkdown(text, '<p>## Page notes</p><p><b>Viewport:</b> 1496×899</p>')).toBe(true);
  });

  test('lists, quotes, fences and tables are Markdown', () => {
    expect(pasteAsMarkdown('- one\n- two', '')).toBe(true);
    expect(pasteAsMarkdown('1. first\n2. second', '')).toBe(true);
    expect(pasteAsMarkdown('> quoted', '')).toBe(true);
    expect(pasteAsMarkdown('```ts\nconst a = 1;\n```', '')).toBe(true);
    expect(pasteAsMarkdown('| a | b |\n| - | - |\n| 1 | 2 |', '')).toBe(true);
  });

  test('plain prose, and HTML that already has the structure, paste as they are', () => {
    expect(pasteAsMarkdown('Just a sentence with 3 * 4 in it.', '')).toBe(false);
    expect(pasteAsMarkdown('Use **bold** here', '')).toBe(false);
    expect(pasteAsMarkdown('# Title\n- item', '<h1>Title</h1><ul><li>item</li></ul>')).toBe(false);
    expect(pasteAsMarkdown('   ', '')).toBe(false);
  });
});
