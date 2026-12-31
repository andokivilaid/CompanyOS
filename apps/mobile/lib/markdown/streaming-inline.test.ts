import { describe, expect, test } from 'bun:test';
import { closeStreamingInline } from './streaming-inline';

describe('closeStreamingInline', () => {
  const cases: [string, string][] = [
    ['plain text', 'plain text'],
    ['a **bold', 'a **bold**'],
    ['a **bold ', 'a **bold** '],
    ['a **bold** and', 'a **bold** and'],
    ['an *ital', 'an *ital*'],
    ['a ***both', 'a ***both***'],
    ['a **bold *and', 'a **bold *and***'],
    ['run `pnpm i', 'run `pnpm i`'],
    ['run `a **b', 'run `a **b`'],
    ['~~gone', '~~gone~~'],
    ['==lit', '==lit=='],
    ['a <u>under', 'a <u>under</u>'],
    ['a <u>under</u> b', 'a <u>under</u> b'],
    ['a <su', 'a '],
    ['see [the docs](https://exa', 'see the docs'],
    ['see [the docs](https://example.com) now', 'see [the docs](https://example.com) now'],
    ['see [the', 'see the'],
    ['see [**the', 'see **the**'],
    ['- [', '- '],
    ['- [x', '- '],
    ['- [x] do **it', '- [x] do **it**'],
    ['* item', '* item'],
    ['2 * 3 is 6', '2 * 3 is 6'],
    ['snake_case_name', 'snake_case_name'],
    ['costs $5 and', 'costs $5 and'],
    ['so $x^2 +', 'so '],
    ['so \\(x^2', 'so '],
    ['a == b', 'a == b'],
    ['done **one\n\nnext *two', 'done **one\n\nnext *two*'],
    ['- **a**\n- **b', '- **a**\n- **b**'],
    ['one **two\nthree', 'one **two\nthree**'],
    ['a \\*star', 'a \\*star'],
  ];
  for (const [input, output] of cases) {
    test(JSON.stringify(input), () => expect(closeStreamingInline(input)).toBe(output));
  }

  test('every prefix of a rich line returns, and the whole line is unchanged', () => {
    const line = 'A **bold *mix*** with `code`, ~~old~~, [link](https://example.com/a_b), <kbd>Cmd</kbd> and $x^2$.';
    for (let i = 0; i <= line.length; i++) expect(typeof closeStreamingInline(line.slice(0, i))).toBe('string');
    expect(closeStreamingInline(line)).toBe(line);
  });
});

describe('closeStreamingInline on a 1 MB line', () => {
  const MB = 1_000_000;
  const fill = (unit: string) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const timed = (text: string) => {
    const started = performance.now();
    const out = closeStreamingInline(text);
    return { out, ms: performance.now() - started };
  };

  test('a million unclosed `[` return in well under a second', () => {
    const { out, ms } = timed(`see ${fill('[a ')}`);
    expect(ms).toBeLessThan(1000);
    expect(out.startsWith('see a a a ')).toBe(true);
    expect(out).not.toContain('[');
  });

  test('a million `[` closed by one `]` return in well under a second', () => {
    const { out, ms } = timed(`${fill('[')}]`);
    expect(ms).toBeLessThan(1000);
    expect(out.length).toBe(MB + 1);
  });

  test('a million `<` that open no tag return in well under a second', () => {
    expect(timed(fill('<x ')).ms).toBeLessThan(1000);
  });

  test('dropped brackets read the same as the rebuilt line did', () => {
    expect(closeStreamingInline('a[_b')).toBe('a_b');
    expect(closeStreamingInline('x [[[ **y')).toBe('x  **y**');
    expect(closeStreamingInline('see [a [b')).toBe('see a b');
    expect(closeStreamingInline('see [a [x')).toBe('see a ');
    expect(closeStreamingInline('see [a ![img')).toBe('see a ');
    expect(closeStreamingInline('see [a](b [c](https://x')).toBe('see a');
    expect(closeStreamingInline('[a] [b](c) [d')).toBe('[a] [b](c) d');
    expect(closeStreamingInline('[a\\] b [c')).toBe('a\\] b c');
  });
});
