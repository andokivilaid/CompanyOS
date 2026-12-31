import { describe, expect, test } from 'bun:test';

import { mergeErrorLine, reviewVerdictErrorText } from './merge-error';

const refused = (code: string, details?: Record<string, unknown>, status = 409) => ({
  message: 'server text',
  status,
  code,
  details: details ?? { error: 'server text', code },
});

describe('mergeErrorLine', () => {
  test('a conflict names how many files the newer change shares', () => {
    expect(mergeErrorLine(refused('MERGE_CONFLICT', { conflicts: ['a', 'b'] }))).toEqual({
      key: 'review.mergeError.conflict',
      values: { count: 2 },
    });
    expect(mergeErrorLine(refused('MERGE_CONFLICT', {}))).toEqual({ key: 'review.mergeError.conflictNoCount' });
  });

  test('a change that is no longer open says what happened to it', () => {
    expect(mergeErrorLine(refused('CR_NOT_OPEN', { status: 'merged' })).key).toBe('review.mergeError.alreadyMerged');
    expect(mergeErrorLine(refused('CR_NOT_OPEN', { status: 'closed' })).key).toBe('review.mergeError.alreadyDismissed');
    expect(mergeErrorLine(refused('CR_NOT_OPEN')).key).toBe('review.mergeError.notOpen');
    expect(mergeErrorLine(refused('CR_ALREADY_MERGED')).key).toBe('review.mergeError.alreadyMerged');
  });

  test('every refusal code has its own sentence', () => {
    const cases: Array<[string, string, number?]> = [
      ['CR_HEAD_MOVED', 'headMoved'],
      ['CR_NOTHING_TO_MERGE', 'nothingToMerge'],
      ['CR_HEAD_GONE', 'headGone'],
      ['CR_SECRET_DETECTED', 'secret'],
      ['MANIFEST_INVALID', 'manifestInvalid'],
      ['CR_GOVERNANCE_UNVERIFIED', 'governanceUnverified'],
      ['CR_SELF_MERGE_REFUSED', 'selfMerge', 403],
      ['repository_disconnected', 'repoDisconnected'],
      ['repository_push_rejected', 'pushRejected'],
      ['git_mirror_unavailable', 'gitUnavailable', 503],
      ['CR_MERGE_FAILED', 'failed'],
      ['CR_RISK_NOT_LOW', 'riskNotLow'],
    ];
    for (const [code, key, status] of cases) {
      expect(mergeErrorLine(refused(code, undefined, status)).key).toBe(`review.mergeError.${key}`);
    }
  });

  test('a merge that still runs on the server never says nothing was merged', () => {
    expect(mergeErrorLine(refused('CR_HELD_MERGE_BUSY')).key).toBe('review.mergeError.unknown');
  });

  test('a 403 with no known code says the viewer may not merge', () => {
    expect(mergeErrorLine(refused('403', undefined, 403)).key).toBe('review.mergeError.forbidden');
  });

  test('another refusal is a failed merge; no answer at all leaves the outcome open', () => {
    expect(mergeErrorLine(refused('SOMETHING_NEW', undefined, 422)).key).toBe('review.mergeError.failed');
    expect(mergeErrorLine(new Error('Network request failed')).key).toBe('review.mergeError.unknown');
    expect(mergeErrorLine(refused('500', undefined, 500)).key).toBe('review.mergeError.unknown');
    expect(mergeErrorLine(undefined).key).toBe('review.mergeError.unknown');
  });
});

describe('reviewVerdictErrorText', () => {
  const t = (key: string, values?: Record<string, unknown>) => (values ? `${key}:${values.count}` : key);

  test('a merge maps its code; the server message never shows', () => {
    expect(reviewVerdictErrorText(t, refused('MERGE_CONFLICT', { conflicts: ['a'] }), 'merge')).toBe(
      'review.mergeError.conflict:1',
    );
  });

  test('another call shows the server message, or that nothing changed', () => {
    expect(reviewVerdictErrorText(t, new Error('Already closed'), 'close')).toBe('Already closed');
    expect(reviewVerdictErrorText(t, {}, 'resolve_approval')).toBe('review.actionFailed');
  });
});
