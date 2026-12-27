import { describe, expect, test } from 'bun:test';
import type { ReviewItem } from '@kortix/sdk';

import { RISK_SIGNAL, riskLevelKey, riskReasonLine, riskSignal } from './review-risk';

const change = (risk: string, detail: Record<string, unknown> = {}) =>
  ({ id: 'cr:1', kind: 'change', risk, status: 'needs_you', detail: { whatChanged: [], ...detail } }) as unknown as ReviewItem;

describe('risk signal', () => {
  test('more and warmer bars, more risk', () => {
    expect(RISK_SIGNAL).toEqual({
      none: { bars: 1, tone: 'blue' },
      low: { bars: 2, tone: 'green' },
      medium: { bars: 3, tone: 'orange' },
      high: { bars: 4, tone: 'red' },
    });
  });

  test('an unknown rating reads as medium', () => {
    expect(riskSignal('extreme')).toEqual(RISK_SIGNAL.medium);
    expect(riskLevelKey('extreme')).toBe('review.risk.level.medium');
    expect(riskLevelKey('high')).toBe('review.risk.level.high');
  });
});

describe('riskReasonLine', () => {
  test('a change that cannot merge says why first, at any risk', () => {
    expect(riskReasonLine(change('low', { blocked: { code: 'conflict', count: 2 } }))).toEqual({
      key: 'review.risk.blocked.conflict',
      values: { count: 2 },
    });
    // No count: the sentence names no number.
    expect(riskReasonLine(change('low', { blocked: { code: 'conflict', count: 0 } }))).toEqual({
      key: 'review.risk.blocked.conflictNoCount',
    });
    expect(riskReasonLine(change('high', { blocked: { code: 'nothing_to_merge', count: 0 } }))).toEqual({
      key: 'review.risk.blocked.nothing_to_merge',
    });
  });

  test('a low-risk or no-risk change has no reason', () => {
    expect(riskReasonLine(change('low', { riskReasons: [{ code: 'runs_code', count: 1, paths: [] }] }))).toBeNull();
    expect(riskReasonLine(change('none'))).toBeNull();
  });

  test('the strongest known reason wins; an unknown code is skipped', () => {
    const item = change('high', {
      riskReasons: [
        { code: 'future_code', count: 1, paths: [] },
        { code: 'deletes_files', count: 4, paths: [] },
        { code: 'config', count: 1, paths: [] },
      ],
    });
    expect(riskReasonLine(item)).toEqual({ key: 'review.risk.reason.deletes_files', values: { count: 4 } });
  });

  test('a large change counts every file it lands', () => {
    const item = change('medium', { riskReasons: [{ code: 'large', count: 1, paths: [] }], filesChanged: 60 });
    expect(riskReasonLine(item)).toEqual({ key: 'review.risk.reason.large', values: { count: 60 } });
  });

  test('an unrated change and another kind have no reason', () => {
    expect(riskReasonLine(change('medium'))).toBeNull();
    expect(riskReasonLine({ ...change('high'), kind: 'output' } as unknown as ReviewItem)).toBeNull();
  });
});
