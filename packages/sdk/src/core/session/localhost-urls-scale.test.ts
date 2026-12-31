import { describe, expect, test } from 'bun:test';
import { detectLocalhostUrls } from './url';

describe('detectLocalhostUrls on a very long message', () => {
  test('a megabyte of code spans and links is read in one pass', () => {
    const text = Array.from({ length: 40_000 }, (_, i) => `\`item${i}\` http://localhost:3000/p${i} `).join('');
    const started = performance.now();
    const found = detectLocalhostUrls(text);
    expect(found).toHaveLength(40_000);
    expect(found.some((url) => url.inCodeBlock)).toBe(false);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test('code spans, fences and plain text are still told apart', () => {
    const text = 'see http://localhost:3000/a or `http://localhost:3000/b`\n```sh\n`x` curl http://localhost:3000/c\n```\nthen http://localhost:3000/d';
    expect(detectLocalhostUrls(text).map((url) => [url.path, url.inCodeBlock])).toEqual([['/a', false], ['/b', true], ['/c', true], ['/d', false]]);
  });
});
