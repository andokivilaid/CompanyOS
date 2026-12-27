import { describe, expect, test } from 'bun:test';

import {
  isCompleteReviewFeed,
  isReviewNeed,
  needsBySession,
  reviewNeedsYouTotal,
} from './use-review-session-summary';

describe('needsBySession', () => {
  test('two things in one session count as two, not as the larger of two lists', () => {
    expect(needsBySession([{ session_id: 's1' }, { session_id: 's1' }, { session_id: 's2' }])).toEqual({ s1: 2, s2: 1 });
    expect(needsBySession([{ session_id: 's1' }], { s1: 1 })).toEqual({ s1: 2 });
  });

  test('a helper session\'s ask marks the session the person has open, once each', () => {
    expect(needsBySession([
      { session_id: 'child', surface_session_id: 'parent' },
      { session_id: 'parent', surface_session_id: 'parent' },
    ])).toEqual({ child: 1, parent: 2 });
  });

  test('an item with no session marks none', () => {
    expect(needsBySession([{ session_id: null, surface_session_id: null }])).toEqual({});
  });
});

describe('reviewNeedsYouTotal: the count without the needs-you list', () => {
  test('adds the open asks that are not approvals to the review needs-you', () => {
    expect(reviewNeedsYouTotal(2, [{ kind: 'question' }, { kind: 'approval' }, { kind: 'permission' }])).toBe(4);
  });

  test('no asks yet leave the review needs-you as it is', () => {
    expect(reviewNeedsYouTotal(2, undefined)).toBe(2);
  });
});

describe('isCompleteReviewFeed', () => {
  const feed = { items: [], resolved_today: [], by_bot: {}, review_total: 3 };
  test('a failed store that Review is made of makes the list partial', () => {
    expect(isCompleteReviewFeed(feed)).toBe(true);
    expect(isCompleteReviewFeed({ ...feed, failed_sources: ['goals'] })).toBe(true);
    expect(isCompleteReviewFeed({ ...feed, failed_sources: ['asks'] })).toBe(false);
    expect(isCompleteReviewFeed({ ...feed, review_total: undefined })).toBe(false);
  });

  test('goals and tasks are not Review\'s', () => {
    expect(isReviewNeed({ kind: 'goal' })).toBe(false);
    expect(isReviewNeed({ kind: 'task_ready' })).toBe(false);
    expect(isReviewNeed({ kind: 'grant' })).toBe(true);
  });
});
