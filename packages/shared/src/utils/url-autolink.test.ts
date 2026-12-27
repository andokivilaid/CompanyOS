import { describe, test, expect } from 'bun:test';
import { autoLinkUrls, openMarkdownLinkAtEnd } from './url-autolink';

describe('autoLinkUrls', () => {
  test('returns empty string unchanged', () => {
    expect(autoLinkUrls('')).toBe('');
  });

  test('returns text with no links unchanged', () => {
    expect(autoLinkUrls('just some plain text here')).toBe('just some plain text here');
  });

  test('linkifies a full https url', () => {
    expect(autoLinkUrls('see https://github.com/kubet/mk-blog now')).toBe(
      'see [https://github.com/kubet/mk-blog](https://github.com/kubet/mk-blog) now',
    );
  });

  test('linkifies a bare domain by adding https protocol', () => {
    expect(autoLinkUrls('visit example.com today')).toBe(
      'visit [example.com](https://example.com) today',
    );
  });

  test('linkifies a www-prefixed url and keeps www in the href', () => {
    expect(autoLinkUrls('go to www.example.com')).toBe(
      'go to [www.example.com](https://www.example.com)',
    );
  });

  test('converts an email into a mailto link', () => {
    expect(autoLinkUrls('mail me at user@example.com please')).toBe(
      'mail me at [user@example.com](mailto:user@example.com) please',
    );
  });

  test('does not double-wrap an existing markdown link', () => {
    const input = 'click [here](https://example.com)';
    expect(autoLinkUrls(input)).toBe(input);
  });

  test('does not linkify urls inside inline code', () => {
    const input = 'run `curl example.com`';
    expect(autoLinkUrls(input)).toBe(input);
  });

  test('does not linkify urls inside a fenced code block', () => {
    const input = '```\nfetch example.com\n```';
    expect(autoLinkUrls(input)).toBe(input);
  });

  test('linkifies domains between escaped currency amounts (post-preprocess)', () => {
    const input =
      'raised \\$4M). Earlier from example.com. Built SoftGen (\\$50K MRR).';
    expect(autoLinkUrls(input)).toBe(
      'raised \\$4M). Earlier from [example.com](https://example.com). Built SoftGen (\\$50K MRR).',
    );
  });

  test('does not linkify urls inside inline math', () => {
    const input = 'value $a.com$ end';
    expect(autoLinkUrls(input)).toBe(input);
  });

  test('still protects urls inside block math', () => {
    const input = 'equation $$x = \\text{see example.com}$$ end';
    expect(autoLinkUrls(input)).toBe(input);
  });

  test('does not linkify urls inside angle brackets', () => {
    const input = 'see <https://example.com>';
    expect(autoLinkUrls(input)).toBe(input);
  });

  test('linkifies multiple urls in the same text', () => {
    const result = autoLinkUrls('a.com and b.org');
    expect(result).toBe('[a.com](https://a.com) and [b.org](https://b.org)');
  });

  test('preserves a path on a bare domain', () => {
    expect(autoLinkUrls('open example.com/path/to/page')).toBe(
      'open [example.com/path/to/page](https://example.com/path/to/page)',
    );
  });

  test('does not treat a plain sentence word as a domain', () => {
    expect(autoLinkUrls('hello world end')).toBe('hello world end');
  });

  test('returns non-string input unchanged', () => {
    expect(autoLinkUrls(null as any)).toBeNull();
    expect(autoLinkUrls(undefined as any)).toBeUndefined();
  });

  test('skips a bare domain immediately after a slash (file path, old lookbehind semantics)', () => {
    expect(autoLinkUrls('see /etc/config.com for details')).toBe('see /etc/config.com for details');
  });

  test('still links a protocol url even when preceded by a slash', () => {
    expect(autoLinkUrls('mirror /https://example.com')).toBe(
      'mirror /[https://example.com](https://example.com)',
    );
  });

  test('protects adjacent inline math spans without consuming separators', () => {
    expect(autoLinkUrls('$a.com$$b.org$')).toBe('$a.com$$b.org$');
  });

  test('escaped dollars do not open math spans, so following urls still link', () => {
    expect(autoLinkUrls('costs \\$5 at example.com today')).toBe(
      'costs \\$5 at [example.com](https://example.com) today',
    );
  });

  test('inline math spanning a url keeps it unlinked', () => {
    expect(autoLinkUrls('math $x = example.com$ end')).toBe('math $x = example.com$ end');
  });

  // `[1]: https://…` defines the target of a reference-style link, `[text][1]`.
  // Linkifying its URL turned the definition into `[1]: [https://…](https://…)`,
  // a destination beginning `[https`: sanitize stripped it and every reference
  // rendered as `text [blocked]`.
  describe('link reference definitions', () => {
    test('leave the definition line as written', () => {
      const input = [
        'Sources: [the docs][1] and [the changelog][two].',
        '',
        '[1]: https://example.com/docs',
        '[two]: https://example.com/changelog "Changelog"',
        '   [x]: https://example.com/x',
      ].join('\n');
      expect(autoLinkUrls(input)).toBe(input);
    });

    test('bare urls elsewhere in the text still link', () => {
      expect(autoLinkUrls('See example.com.\n\n[1]: https://example.com/docs')).toBe(
        'See [example.com](https://example.com).\n\n[1]: https://example.com/docs',
      );
    });
  });

  // While a turn streams, the text can end inside a link. Linkifying the
  // half-written URL there wrapped it in a second link, so the reader saw
  // `[label]([https://…](https://…)` — a raw `[label](` followed by a link to a
  // truncated URL — until the closing paren arrived. The open link is left as
  // written; Streamdown's remend closes it for display.
  describe('a link still being written at the end of the text', () => {
    test('leaves a half-written destination alone', () => {
      const input = 'Here it is:\n\n[Connect Outlook](https://dev.example.com/connect/ksl_ab';
      expect(autoLinkUrls(input)).toBe(input);
    });

    test('leaves a half-written label alone when the label is a url', () => {
      expect(autoLinkUrls('see [https://example.com/pa')).toBe('see [https://example.com/pa');
      expect(autoLinkUrls('see [https://example.com/path](https://example.com/pa')).toBe(
        'see [https://example.com/path](https://example.com/pa',
      );
    });

    test('still linkifies text before the open link', () => {
      expect(autoLinkUrls('try example.com or [the docs](https://docs.example.com/gu')).toBe(
        'try [example.com](https://example.com) or [the docs](https://docs.example.com/gu',
      );
    });

    test('an unclosed bracket on an earlier line protects nothing after it', () => {
      expect(autoLinkUrls('arr[0\nsee example.com')).toBe(
        'arr[0\nsee [example.com](https://example.com)',
      );
    });

    test('a finished link at the end is not an open one', () => {
      expect(autoLinkUrls('[docs](https://docs.example.com) and example.com')).toBe(
        '[docs](https://docs.example.com) and [example.com](https://example.com)',
      );
    });
  });

  test('a bare domain whose label ends in a hyphen is not a host', () => {
    expect(autoLinkUrls('see foo-.com now')).toBe('see foo-.com now');
    expect(autoLinkUrls('see my-site.com now')).toBe('see [my-site.com](https://my-site.com) now');
  });

  test('edge cases: punctuation, trailing parens, multi-subdomain bare TLDs, uppercase protocol/domains, mixed prose+URLs+emails+code+math', () => {
    const legacyEmailRe = /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]{1,255}\.[a-zA-Z]{2,24}/g;
    const legacyUrlRe =
      /(?:https?:\/\/(?:www\.)?|www\.)[-a-zA-Z0-9@:%._+~#=]{1,256}(?:\.[a-zA-Z0-9()]{1,6}){1,64}\b(?:[-a-zA-Z0-9()@:%_+.~#?&/=]*)|(?:[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.){1,64}(?:com|org|net|io|dev|app|ai|co|uk|de|fr|it|es|jp|cn|in|br|au|ca|us|gov|edu|xyz|info|tech|online|site|me|cc|ws|name|mobi|tv|biz|us|eu|academy|agency|blog|chat|cloud|digital|email|finance|global|health|legal|media|money|news|page|shop|store|studio|ventures|vc|world)\b(?:\/[-a-zA-Z0-9()@:%_+.~#?&/=]*)?/g;
    const legacyAutoLink = (text: string): string => {
      // Reference matcher using the original /g regexes on unprotected strings
      const replacements: Array<{ index: number; length: number; replacement: string }> = [];
      const emailRanges: Array<[number, number]> = [];
      legacyEmailRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = legacyEmailRe.exec(text)) !== null) {
        emailRanges.push([m.index, m.index + m[0].length - 1]);
        replacements.push({ index: m.index, length: m[0].length, replacement: `[${m[0]}](mailto:${m[0]})` });
      }
      legacyUrlRe.lastIndex = 0;
      while ((m = legacyUrlRe.exec(text)) !== null) {
        const idx = m.index;
        // The one rule the regexes never had: the mark that ends a sentence is not part of the address.
        const url = m[0].replace(/[.:?]+$/, '');
        const isBare = !/^(?:https?:\/\/|www\.)/i.test(url);
        if (isBare && idx > 0 && (text[idx - 1] === '/' || text[idx - 1] === '@')) continue;
        if (isBare && /-\./.test(url.split('/', 1)[0])) continue;
        if (emailRanges.some(([s, e]) => idx <= e && idx + url.length - 1 >= s)) continue;
        let href = url;
        if (!/^https?:\/\//i.test(url)) {
          href = `https://${url.replace(/^www\./, '')}`;
          if (url.startsWith('www.')) href = `https://${url}`;
        }
        replacements.push({ index: idx, length: url.length, replacement: `[${url}](${href})` });
      }
      if (replacements.length === 0) return text;
      replacements.sort((a, b) => a.index - b.index);
      let out = '';
      let c = 0;
      for (const r of replacements) {
        out += text.slice(c, r.index) + r.replacement;
        c = r.index + r.length;
      }
      return out + text.slice(c);
    };

    const corpus = [
      // Punctuation & trailing parens
      'Check (https://en.wikipedia.org/wiki/Foo_(bar)), example.com! Really? Yes; www.test.org.',
      'See https://example.com/a(b)c and (example.io/path).',
      'End of sentence. Next sentence. Version 1.2.3 is out. Wait... really.',
      // Multi-subdomain bare TLDs & compound TLDs
      'Visit a.b.c.d.example.com and app.staging.company.co.uk/docs?x=1#top and foo.com.br',
      'Look at foo.ventures and bar.venturesx and baz.com_1 and qux.com2 and test.io',
      'Prefix mywww.example.com and mywww.example.local and foo-www.example.org',
      // Hyphen & boundary edge cases
      'foo-.bar.com and foo.-bar.com and foo..bar.com and -.com and a--.-.com and example.com-test.org',
      `${'a'.repeat(70)}.com and ${'a'.repeat(70)}.bar.com and a-${'b'.repeat(62)}.com`,
      `${'a.'.repeat(70)}com`,
      // Uppercase protocol / domains
      'HTTP://EXAMPLE.COM and HTTPS://GITHUB.COM/FOO and EXAMPLE.COM and EXAMPLE.com and https://EXAMPLE.COM/Path and WWW.example.com and /WWW.example.com',
      // Emails & overlapping edges
      'a@b.com foo@bar@baz.com user@foo.com@bar.com @example.com http://foo@bar.com',
      `${'a'.repeat(70)}@example.com and first.last+tag%1@sub.domain.co.uk`,
      // Invalid protocol prefixes followed by valid links
      'http://localhost and https://foo/bar.com and www.foo and example.dev/api',
      'http://a_b.com and www.a_b.com and example.com.http://foo.bar',
      'http://example.com and https://www.example.org/p?q=1&r=2',
    ];
    for (const input of corpus) {
      expect(autoLinkUrls(input)).toBe(legacyAutoLink(input));
    }

    // Mixed prose + URLs + emails + code + math + markdown links + angle links + definitions + open link
    const mixed = [
      'Hi! Contact alice@example.com or visit sub.docs.example.dev/guide and www.example.org now.',
      'Ignore `code.com`, ```\nfenced.io\n```, $x.com$, $$y.org$$, <https://angle.com>, [lbl](https://linked.com).',
      '[ref]: https://def.example.com',
      'Streaming [open](https://half.example.com/pa',
    ].join('\n');
    expect(autoLinkUrls(mixed)).toBe(
      [
        'Hi! Contact [alice@example.com](mailto:alice@example.com) or visit [sub.docs.example.dev/guide](https://sub.docs.example.dev/guide) and [www.example.org](https://www.example.org) now.',
        'Ignore `code.com`, ```\nfenced.io\n```, $x.com$, $$y.org$$, <https://angle.com>, [lbl](https://linked.com).',
        '[ref]: https://def.example.com',
        'Streaming [open](https://half.example.com/pa',
      ].join('\n'),
    );
  });

  test('the mark that ends a sentence stays outside the link', () => {
    const url = 'https://example.com/a/pull/12';
    expect(autoLinkUrls(`See ${url}.`)).toBe(`See [${url}](${url}).`);
    expect(autoLinkUrls(`Did you see ${url}?`)).toBe(`Did you see [${url}](${url})?`);
    expect(autoLinkUrls(`From ${url}: done`)).toBe(`From [${url}](${url}): done`);
    expect(autoLinkUrls(`${url}?a=1.5 next`)).toBe(`[${url}?a=1.5](${url}?a=1.5) next`);
  });

  test('16KB plain English prose with sentence periods hits the fast path in sub-millisecond time', () => {
    const sentence =
      'The quick brown fox jumps over the lazy dog in a quiet autumn forest. Meanwhile, engineers review logs, verify metrics, and ship clean fixes. ';
    const prose = sentence.repeat(Math.ceil(16_384 / sentence.length));
    // Warm up JIT
    expect(autoLinkUrls(prose)).toBe(prose);
    const iters = 100;
    const t0 = performance.now();
    for (let i = 0; i < iters; i++) {
      expect(autoLinkUrls(prose)).toBe(prose);
    }
    const avgMs = (performance.now() - t0) / iters;
    expect(avgMs).toBeLessThan(1.0);
  });

  test('adversarial (ReDoS-shaped) input stays fast and correct', () => {
    // Before the quantifiers were bounded, these repetitive strings drove the
    // email / markdown-link / angle-link regexes into polynomial backtracking
    // (seconds+) on user-controlled chat content. Bounded quantifiers keep every
    // match attempt constant-work, so the whole scan stays linear (single-digit
    // ms per input). The time budget is deliberately GENEROUS — a regression to
    // super-linear behaviour on these 50k-char inputs costs seconds-to-minutes
    // (or hangs), which still trips this bound (or the test timeout), while the
    // slack keeps a loaded CI runner from flaking on ordinary scheduling jitter.
    const cases = [
      '%'.repeat(50_000), // email local-part run that never reaches '@'
      'a.'.repeat(30_000), // dotted run with no '@' and no TLD
      '['.repeat(50_000), // markdown-link opens that never reach ']('
      '[]('.repeat(15_000), // link prefixes that never close
      '<http://'.repeat(15_000), // angle links that never close '>'
      `${'['.repeat(50_000)}\nx`, // unclosed labels, then a later line
      `${'[a]('.repeat(12_000)}\n`, // destinations that never close, then a newline
      `[${'a '.repeat(25_000)}`, // one label left open to the very end
      `[${'a'.repeat(50_000)}\n`.repeat(2), // definition-shaped lines that never reach ']:'
    ];
    for (const input of cases) {
      const start = Date.now();
      const out = autoLinkUrls(input);
      expect(typeof out).toBe('string');
      expect(Date.now() - start).toBeLessThan(10_000);
    }
  });
});

describe('openMarkdownLinkAtEnd', () => {
  test('reports a destination that is still arriving', () => {
    expect(openMarkdownLinkAtEnd('Here:\n[Connect Outlook](https://host/connect/ks')).toEqual({
      start: 6,
      label: 'Connect Outlook',
      destination: 'https://host/connect/ks',
    });
  });

  test('reports a label that is still arriving, with no destination yet', () => {
    expect(openMarkdownLinkAtEnd('see [Connect Out')).toEqual({
      start: 4,
      label: 'Connect Out',
      destination: null,
    });
  });

  test('an empty destination is still an open one', () => {
    expect(openMarkdownLinkAtEnd('[docs](')).toEqual({ start: 0, label: 'docs', destination: '' });
  });

  test('finished links, earlier lines, and plain text are not open', () => {
    expect(openMarkdownLinkAtEnd('[docs](https://example.com)')).toBeNull();
    expect(openMarkdownLinkAtEnd('[docs](https://example.com) and more')).toBeNull();
    expect(openMarkdownLinkAtEnd('arr[0\nnext line')).toBeNull();
    expect(openMarkdownLinkAtEnd('no brackets at all')).toBeNull();
    expect(openMarkdownLinkAtEnd('')).toBeNull();
  });
});
