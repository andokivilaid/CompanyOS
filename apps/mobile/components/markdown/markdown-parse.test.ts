/**
 * Find in chat's counts at scale: a section nested thousands deep, and a
 * thousand short answers counted again for a second query.
 */
import { describe, expect, mock, test } from 'bun:test';

const host = () => null;
mock.module('react-native', () => ({
  StyleSheet: { create: (s: unknown) => s, flatten: (s: unknown) => s, hairlineWidth: 1 },
  View: host,
  Text: host,
  Image: host,
  TouchableWithoutFeedback: host,
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  Dimensions: { get: () => ({ width: 400, height: 800 }) },
  Linking: { openURL: async () => {} },
}));

const { countMarkdownMatches, markdownTexts, MAX_DETAILS_DEPTH } = await import('./markdown-parse');

describe('countMarkdownMatches', () => {
  test('a section nested 5,000 deep counts in well under a second, its word once', () => {
    const depth = 5000;
    const text = `${'<details><summary>s</summary>\n\n'.repeat(depth)}x${'\n\n</details>'.repeat(depth)}`;
    const started = performance.now();
    expect(countMarkdownMatches(text, 'x')).toBe(1);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('1 MB of sections nested past the depth limit counts in a few seconds', () => {
    const open = '<details><summary>s</summary>\n\n';
    const depth = Math.floor(1_000_000 / (open.length + 12));
    const text = `${open.repeat(depth)}needle\n\n${'</details>\n\n'.repeat(depth)}`;
    const started = performance.now();
    expect(countMarkdownMatches(text, 'needle')).toBe(1);
    expect(performance.now() - started).toBeLessThan(5000);
  }, 60_000);

  test('a section a few deep still counts its titles and its body', () => {
    const text = '<details><summary>one</summary>\n\n<details><summary>two</summary>\n\nthree two\n\n</details>\n\n</details>';
    expect(countMarkdownMatches(text, 'two')).toBe(2);
    expect(markdownTexts(text)).toEqual(['one', 'two', 'three two']);
    expect(MAX_DETAILS_DEPTH).toBeGreaterThanOrEqual(8);
  });
});
