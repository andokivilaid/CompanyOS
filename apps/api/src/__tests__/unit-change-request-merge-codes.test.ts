// Review system: the codes and fields Review reads from a change request.
import { describe, expect, test } from 'bun:test';
import { autoDismissedOf } from '../projects/change-requests';
import { NothingToMergeError } from '../projects/git/merge';

describe('merge refusal codes', () => {
  test('a head already on the base is CR_NOTHING_TO_MERGE', () => {
    const error = new NothingToMergeError();
    expect(error.code).toBe('CR_NOTHING_TO_MERGE');
    expect(error.message).toContain('Nothing was merged');
  });
});

describe('serialized review state', () => {
  test('auto_dismissed comes from metadata.auto_dismissed, on a closed row only', () => {
    const metadata = { auto_dismissed: { at: '2026-12-08T09:00:00.000Z', after_days: 7, by_rule: 'review_policy.stale_dismiss_days' } };
    expect(autoDismissedOf(metadata, 'closed')).toEqual({ at: '2026-12-08T09:00:00.000Z', after_days: 7 });
    expect(autoDismissedOf(metadata, 'open')).toBeNull();
    expect(autoDismissedOf(metadata, 'merged')).toBeNull();
    expect(autoDismissedOf({}, 'closed')).toBeNull();
    expect(autoDismissedOf({ auto_dismissed: { at: 'x', after_days: 'seven' } }, 'closed')).toBeNull();
  });
});
