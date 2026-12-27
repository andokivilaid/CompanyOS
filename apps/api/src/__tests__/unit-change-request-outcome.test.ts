/**
 * `outcome` on POST/PATCH /change-requests: the validation that answers
 * 400 `CR_OUTCOME_INVALID` (change-request-outcome.ts).
 */
import { describe, expect, test } from 'bun:test';
import { parseChangeRequestOutcome } from '../projects/change-request-outcome';

function rejected(raw: unknown): string {
  const result = parseChangeRequestOutcome(raw);
  if (result.ok) throw new Error('expected CR_OUTCOME_INVALID');
  expect(result.code).toBe('CR_OUTCOME_INVALID');
  return result.error;
}

describe('parseChangeRequestOutcome', () => {
  test('absent or null is no outcome', () => {
    expect(parseChangeRequestOutcome(undefined)).toEqual({ ok: true, outcome: null });
    expect(parseChangeRequestOutcome(null)).toEqual({ ok: true, outcome: null });
  });

  test('a full outcome is trimmed and kept', () => {
    expect(
      parseChangeRequestOutcome({
        summary: '  Adds the yearly price  ',
        changed: ['Pricing table', '  ', 'Footer link'],
        checked: ['Opened the page'],
        preview_url: 'https://preview.example.test/p',
        future_field: 'ignored',
      }),
    ).toEqual({
      ok: true,
      outcome: {
        summary: 'Adds the yearly price',
        changed: ['Pricing table', 'Footer link'],
        checked: ['Opened the page'],
        preview_url: 'https://preview.example.test/p',
      },
    });
  });

  test('all-empty fields are no outcome', () => {
    expect(parseChangeRequestOutcome({ summary: ' ', changed: [] })).toEqual({ ok: true, outcome: null });
  });

  test('limits: summary 200, 8 lines, 160 per line', () => {
    expect(parseChangeRequestOutcome({ summary: 'a'.repeat(200) }).ok).toBe(true);
    expect(rejected({ summary: 'a'.repeat(201) })).toContain('200');
    expect(rejected({ changed: Array.from({ length: 9 }, () => 'x') })).toContain('8');
    expect(rejected({ checked: ['b'.repeat(161)] })).toContain('160');
  });

  test('wrong shapes are rejected', () => {
    rejected('a sentence');
    rejected(['a']);
    rejected({ summary: 5 });
    rejected({ changed: 'one line' });
    rejected({ checked: [1] });
    rejected({ preview_url: 7 });
  });

  test('preview_url must be http or https', () => {
    expect(parseChangeRequestOutcome({ preview_url: 'http://localhost:3000/' }).ok).toBe(true);
    rejected({ preview_url: 'not a url' });
    rejected({ preview_url: 'javascript:alert(1)' });
    rejected({ preview_url: 'ftp://files.example.test/a' });
  });

  test('options: up to 3 labels, trimmed, at most one recommended (C6)', () => {
    expect(
      parseChangeRequestOutcome({ options: [{ label: ' Merge it ', recommended: true }, { label: 'Use the short title' }] }),
    ).toEqual({ ok: true, outcome: { options: [{ label: 'Merge it', recommended: true }, { label: 'Use the short title' }] } });
    expect(parseChangeRequestOutcome({ options: [] })).toEqual({ ok: true, outcome: null });
  });

  test('options: every bad shape answers CR_OUTCOME_INVALID', () => {
    expect(rejected({ options: 'Merge' })).toContain('outcome.options');
    expect(rejected({ options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }, { label: 'd' }] })).toContain('the limit is 3');
    expect(rejected({ options: [{ label: 'x'.repeat(61) }] })).toContain('the limit is 60');
    expect(rejected({ options: [{ label: '  ' }] })).toContain('needs a label');
    expect(rejected({ options: [{ label: 'a', recommended: 'yes' }] })).toContain('recommended');
    expect(rejected({ options: [{ label: 'a', recommended: true }, { label: 'b', recommended: true }] })).toContain('at most one');
  });
});
