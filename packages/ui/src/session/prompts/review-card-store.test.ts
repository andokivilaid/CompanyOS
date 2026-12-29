import type { ApiReviewItem } from '@kortix/sdk';
import { beforeEach, describe, expect, test } from 'bun:test';

import { lastWroteAt } from '../../workspace/bots/bot-ask-plan';
import { reviewAsks, reviewOfOutput, useReviewCardStore } from './review-card-store';

const at = (minute: number) => `2026-12-28T10:${String(minute).padStart(2, '0')}:00.000Z`;
const change = { id: 'cr:1', at: at(10) };
const asks = (review = change, sentAt: string | null = null) => reviewAsks(review, useReviewCardStore.getState().hidden, sentAt);

beforeEach(() => useReviewCardStore.setState({ hidden: [] }));

describe('the review card asks once', () => {
  test('work that arrived after the last message asks, also when the person was away', () => {
    expect(asks(change, at(5))).toBe(true);
    expect(asks(change, null)).toBe(true);
  });

  test('the next message puts it away; newer work asks again', () => {
    expect(asks(change, at(11))).toBe(false);
    expect(asks({ id: 'cr:2', at: at(12) }, at(11))).toBe(true);
  });

  test('× closes it for good, not other work and not a new version of it', () => {
    useReviewCardStore.getState().hide([change]);
    expect(asks()).toBe(false);
    expect(asks({ id: 'cr:2', at: at(10) })).toBe(true);
    expect(asks({ ...change, at: at(20) })).toBe(true);
    useReviewCardStore.getState().hide([{ ...change, at: at(20) }]);
    expect(asks({ ...change, at: at(20) })).toBe(false);
    expect(useReviewCardStore.getState().hidden).toHaveLength(1);
  });

  test('an output waits from its newest version', () => {
    const events = [{ kind: 'submitted', at: at(1) }, { kind: 'changes', at: at(2) }, { kind: 'submitted', at: at(3) }, { kind: 'comment', at: at(4) }];
    expect(reviewOfOutput({ id: 'o', item: { created_at: at(1), metadata: { work: { events } } } as unknown as ApiReviewItem })).toEqual({ id: 'review:o', at: at(3) });
  });
});

test('the last message: the oldest loaded one stands in while older pages are left', () => {
  const agent = { author: 'agent', created_at: at(7) };
  expect(lastWroteAt([agent, { author: 'person', created_at: at(8) }, agent], true)).toBe(at(8));
  expect(lastWroteAt([agent], true)).toBe(at(7));
  expect(lastWroteAt([agent], false)).toBe(null);
});
