import { describe, expect, test } from 'bun:test';
import { REPORT_HEADLINE_MAX, reportFiles, reportHeadline, reportOutputs, TASK_REPORT_OUTPUTS_MAX } from './task-report';

describe('task report', () => {
  test('files: each /drives path once, a page or document first', () => {
    const text = 'Saved `/drives/me/Bots/shot.png` and /drives/me/Bots/report.html, see /drives/me/Bots/report.html again and /drives/me/Bots/notes.md.';
    expect(reportFiles(text)).toEqual(['/drives/me/Bots/report.html', '/drives/me/Bots/notes.md', '/drives/me/Bots/shot.png']);
    expect(reportFiles('no files here, only /tmp/x.txt')).toEqual([]);
  });

  test('files: the same paths as the one-regex parser for edge cases', () => {
    // The parser before CodeQL js/polynomial-redos (release v0.18.8): same answers, quadratic time.
    const quadratic = (text: string) => [...new Set([...text.matchAll(/\/drives\/[^\s`'"()<>\]\[,;]+\.[A-Za-z0-9]{1,5}\b/g)].map((m) => m[0]))];
    const cases = [
      '/drives/a.md.', '/drives/a.html-copy', '/drives/a.b.c', '/drives/a.toolong', '/drives/a.md_x', '/drives/a.md/drives/b.md',
      '/drives/.md', '/drives/x/drives/y', 'x/drives/a/b.c1 and /drives/c.tar.gz,', '(/drives/p.pdf)', '/drives/a.mdé', '/drives/a.md next',
      '/drives//drives/q.csv;', '`/drives/a b.md`', '/drives/a.pdf[1]', '/drives/a.12345', '/drives/a.123456', '/drives/a..md', '/drives/a.',
    ];
    for (const text of cases) expect(new Set(reportFiles(text)), text).toEqual(new Set(quadratic(text)));
  });

  test('files: a long run of /drives/ with no extension is read in linear time', () => {
    const started = performance.now();
    expect(reportFiles('/drives/'.repeat(50_000))).toEqual([]);
    expect(reportFiles(`*${'/drives/a'.repeat(40_000)}`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  test('outputs carry the lower-case extension as kind and stop at the cap', () => {
    expect(reportOutputs('Done: /drives/me/Plan.PDF')).toEqual([{ path: '/drives/me/Plan.PDF', kind: 'pdf' }]);
    const many = Array.from({ length: TASK_REPORT_OUTPUTS_MAX + 5 }, (_, i) => `/drives/me/f${i}.txt`).join(' ');
    expect(reportOutputs(many)).toHaveLength(TASK_REPORT_OUTPUTS_MAX);
  });

  test('headline: the first line with words, Markdown marks removed, cut at the cap', () => {
    expect(reportHeadline('\n\n## **Reminder:** call the vendor\nMore detail.')).toBe('Reminder: call the vendor');
    expect(reportHeadline('---\n- `3` invoices sent')).toBe('3 invoices sent');
    expect(reportHeadline('')).toBe('');
    expect(reportHeadline(null)).toBe('');
    const long = reportHeadline('x'.repeat(500));
    expect(long).toHaveLength(REPORT_HEADLINE_MAX);
    expect(long.endsWith('…')).toBe(true);
  });
});
