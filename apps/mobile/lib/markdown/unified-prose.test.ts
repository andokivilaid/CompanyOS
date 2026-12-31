import { beforeAll, describe, expect, test } from 'bun:test';
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { compileProseBlock, joinsProseView, MAX_MERGED_PROSE_CHARS, mergeCompiledProseBlocks, type MarkdownItLike } from './unified-prose';

const appRequire = createRequire(import.meta.url);
const libraryRoot = realpathSync(join(appRequire.resolve('react-native-markdown-display/package.json'), '..'));
const MarkdownIt = createRequire(join(libraryRoot, 'package.json'))('markdown-it') as (o: {
  typographer: boolean;
}) => MarkdownItLike;

let md: MarkdownItLike;
beforeAll(() => {
  md = MarkdownIt({ typographer: true });
});

describe('unified-prose compiler', () => {
  test('merges paragraphs and headings into one flat selectable run sequence', () => {
    const b1 = compileProseBlock('Intro paragraph with **bold** and *italic*.', md, {
      allowInteractiveSpans: true,
    });
    const b2 = compileProseBlock('## Section Heading', md, {
      allowInteractiveSpans: true,
    });
    expect(b1).not.toBeNull();
    expect(b2).not.toBeNull();

    const merged = mergeCompiledProseBlocks([b1!, b2!]);
    const plain = merged.map((r) => r.text).join('');
    expect(plain).toContain('Intro paragraph with bold and italic.');
    expect(plain).toContain('\n\nSection Heading');
    expect(merged.some((r) => r.heading === 2 && r.text === 'Section Heading')).toBe(true);
    expect(merged.some((r) => r.bold && r.text === 'bold')).toBe(true);
    expect(merged.some((r) => r.italic && r.text === 'italic')).toBe(true);
  });

  test('preserves links when interactive spans are allowed and defers them on Expo Go fallback', () => {
    const src = 'Visit [Kortix](https://kortix.ai) for details.';
    const allowed = compileProseBlock(src, md, { allowInteractiveSpans: true });
    expect(allowed).not.toBeNull();
    expect(allowed?.hasInteractiveSpan).toBe(true);
    expect(allowed?.runs.some((r) => r.linkHref === 'https://kortix.ai' && r.text === 'Kortix')).toBe(true);

    const deferred = compileProseBlock(src, md, { allowInteractiveSpans: false });
    expect(deferred).toBeNull();
  });

  test('excludes tables, fenced code, blockquotes, images, and hex swatches from prose merging', () => {
    expect(compileProseBlock('| A | B |\n|---|---|\n| 1 | 2 |', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('```ts\nconst x = 1;\n```', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('> Quoted text', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('![alt](https://example.com/a.png)', md, { allowInteractiveSpans: true })).toBeNull();
    expect(compileProseBlock('Accent `#0ea5e9` swatch.', md, { allowInteractiveSpans: true })).toBeNull();
  });

  test('leaves bullet and ordered lists to the row renderer, so wrapped lines hang under the text', () => {
    for (const src of ['- **First:** alpha\n- **Second:** beta', '1. First step\n2. Second step', '- [Docs](https://kortix.ai)\n- plain']) {
      expect(compileProseBlock(src, md, { allowInteractiveSpans: true })).toBeNull();
    }
  });
});

describe('how much prose one selectable view holds', () => {
  /** How many views a reply's prose blocks become. */
  const views = (sizes: number[]) => {
    let held = 0;
    let count = 0;
    for (const size of sizes) {
      if (!joinsProseView(held, size)) {
        count += 1;
        held = 0;
      }
      held += size;
    }
    return count + (held > 0 ? 1 : 0);
  };

  test('a normal reply is one view, so selection crosses every paragraph', () => {
    expect(views(Array(40).fill(500))).toBe(1);
  });
  test('a 1 MB reply is many views, never one native text of 1 MB', () => {
    expect(views(Array(2000).fill(500))).toBeGreaterThanOrEqual(1_000_000 / MAX_MERGED_PROSE_CHARS);
  });
  test('one block bigger than the cap is still one view of its own', () => {
    expect(views([10, MAX_MERGED_PROSE_CHARS * 2, 10])).toBe(3);
  });
});
