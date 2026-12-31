import { describe, expect, test } from 'bun:test';
import { createRequire } from 'node:module';
import { inlineHtmlPlugin, shiftedText, type InlineHtmlPluginHost } from './inline-html-plugin';

type Token = { type: string; tag: string; content: string; nesting: number; meta: unknown; children: Token[] | null };
// The markdown-it build react-native-markdown-display parses with.
const rendererRequire = createRequire(createRequire(import.meta.url).resolve('react-native-markdown-display/package.json'));
const MarkdownIt = rendererRequire('markdown-it') as (options: { typographer: boolean }) => InlineHtmlPluginHost & {
  parse(text: string, env: object): Token[];
};
const md = MarkdownIt({ typographer: true });
inlineHtmlPlugin(md);
/** `type:content` per inline token, close tokens as `/type`. */
const inline = (text: string) =>
  md
    .parse(text, {})
    .filter((token) => token.type === 'inline')
    .flatMap((token) => token.children ?? [])
    .filter((token) => token.type !== 'text' || token.content)
    .map((token) => (token.nesting === -1 ? `/${token.tag}` : token.nesting === 1 ? token.tag : `${token.type}:${token.content}`));

describe('inline tags', () => {
  test('underline, highlight, keys, raised and lowered text', () => {
    expect(inline('a <u>b **c**</u>')).toEqual(['text:a ', 'u', 'text:b ', 'strong', 'text:c', '/strong', '/u']);
    expect(inline('==lit== <mark>up</mark>')).toEqual(['mark', 'text:lit', '/mark', 'text: ', 'mark', 'text:up', '/mark']);
    expect(inline('<kbd>Cmd</kbd>+<kbd>K</kbd>')).toEqual(['kbd:Cmd', 'text:+', 'kbd:K']);
    expect(inline('H<sub>2</sub>O x<sup>2</sup>')).toEqual(['text:H', 'sub:2', 'text:O x', 'sup:2']);
    expect(inline('a<br>b')).toEqual(['text:a', 'softbreak:', 'text:b']);
  });
  test('an unknown tag, an attribute or a missing close stays text', () => {
    expect(inline('<div>x</div>').join('')).toContain('<div>');
    expect(inline('use <b> here').join('')).toContain('<b>');
    expect(inline('<u onclick="x">y</u>').join('')).toContain('onclick');
    expect(inline('a == b == c').join('')).toContain('==');
  });
  test('a comment draws nothing', () => {
    expect(inline('a<!-- hidden -->b').join('')).not.toContain('hidden');
  });
});

describe('containers', () => {
  const metas = (text: string) => md.parse(text, {}).filter((token) => token.meta).map((token) => token.meta);
  test('task items', () => {
    expect(metas('- [ ] one\n- [x] two\n- three')).toEqual([{ task: true, checked: false }, { task: true, checked: true }]);
    expect(inline('- [x] two')).toEqual(['text:two']);
  });
  test('callouts', () => {
    expect(metas('> [!WARNING]\n> careful')).toEqual([{ alert: 'warning' }]);
    expect(inline('> [!NOTE]\n> read')).toEqual(['text:read']);
  });
  test('footnotes', () => {
    expect(inline('fact[^1]\n\n[^1]: the source')).toEqual(['text:fact', 'sup:1', 'sup:1', 'text: the source']);
  });
});

test('shiftedText maps what Unicode has, or nothing', () => {
  expect(shiftedText('2n+1', 'sup')).toBe('²ⁿ⁺¹');
  expect(shiftedText('2', 'sub')).toBe('₂');
  expect(shiftedText('Q', 'sub')).toBeNull();
});

describe('a 1 MB paragraph', () => {
  const MB = 1_000_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const timed = (text: string) => {
    const started = performance.now();
    md.parse(text, {});
    return performance.now() - started;
  };
  test('200,000 tags that never close parse in seconds, not minutes', () => {
    expect(timed(fill('<b>a '))).toBeLessThan(3000);
  });
  test('20,000 nested tags parse without overflowing the stack (markdown-it caps nesting at 100)', () => {
    expect(() => md.parse(`${'<b>'.repeat(20000)}x${'</b>'.repeat(20000)}`, {})).not.toThrow();
  });
  test('a close tag in another case still closes, and one past the paragraph does not', () => {
    expect(inline('<b>a</B> <u>b')).toEqual(['strong', 'text:a', '/strong', 'text: <u>b']);
    expect(inline('<b>a <b>b</b>')).toEqual(['strong', 'text:a <b>b', '/strong']);
  });
});
