import { describe, expect, test } from 'bun:test';
import { DEFAULT_REVIEW_POLICY, parseReviewPolicy, parseReviewPolicyPatch } from './review-policy';

const ACTOR = '00000000-0000-4000-8000-0000000000aa';

describe('parseReviewPolicy', () => {
  test('a project with no policy reads the defaults: reminders on, dismiss after 7 days', () => {
    expect(parseReviewPolicy(undefined)).toEqual({ reminders: true, stale_dismiss_days: 7 });
    expect(parseReviewPolicy(null)).toEqual({ ...DEFAULT_REVIEW_POLICY });
    expect(parseReviewPolicy([1, 2])).toEqual({ ...DEFAULT_REVIEW_POLICY });
  });

  test('stored values win; a malformed value reads as its default', () => {
    expect(parseReviewPolicy({ reminders: false, stale_dismiss_days: null })).toEqual({ reminders: false, stale_dismiss_days: null });
    expect(parseReviewPolicy({ reminders: 'no', stale_dismiss_days: 0 })).toEqual({ ...DEFAULT_REVIEW_POLICY });
    expect(parseReviewPolicy({ stale_dismiss_days: 366 }).stale_dismiss_days).toBe(7);
  });

  test('keys of the removed auto-merge rule are ignored', () => {
    expect(parseReviewPolicy({ auto_merge: 'low_risk', enabled_by: ACTOR, auto_merge_grace_minutes: 15 })).toEqual({ ...DEFAULT_REVIEW_POLICY });
  });
});

describe('parseReviewPolicyPatch', () => {
  test('accepts each setting in range', () => {
    expect(parseReviewPolicyPatch({ reminders: false })).toEqual({ ok: true, patch: { reminders: false } });
    expect(parseReviewPolicyPatch({ stale_dismiss_days: null })).toEqual({ ok: true, patch: { stale_dismiss_days: null } });
    expect(parseReviewPolicyPatch({})).toEqual({ ok: true, patch: {} });
  });

  test('refuses a wrong type, a value out of range, an unknown key, or a non-object', () => {
    expect(parseReviewPolicyPatch({ reminders: 1 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ stale_dismiss_days: 0 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ stale_dismiss_days: 2.5 }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ auto_merge: 'low_risk' }).ok).toBe(false);
    expect(parseReviewPolicyPatch({ enabled_by: ACTOR })).toEqual({ ok: false, error: '`enabled_by` is not a review policy setting.' });
    expect(parseReviewPolicyPatch(null).ok).toBe(false);
    expect(parseReviewPolicyPatch('x').ok).toBe(false);
  });
});
