import { expect, test } from 'bun:test';

import { openReviewItemHere, registerReviewItemHost, useReviewItemStore } from '../internal/stores/review-item-store';
import { reviewItemToOpenHere } from './review-item-here';

const pid = 'aaaaaaaa-0000-4000-8000-000000000002';
const other = 'aaaaaaaa-0000-4000-8000-000000000009';
const item = 'dddddddd-0000-4000-8000-000000000005';
const review = `/workspaces/${pid}/review`;

test('an output and an approval open over any page of their workspace', () => {
  for (const page of ['agent/scribe', 'sessions/00000000-0000-4000-8000-000000000008', 'drive']) {
    expect(reviewItemToOpenHere(`${review}?id=${item}`, pid, `/workspaces/${pid}/${page}`)).toBe(item);
    expect(reviewItemToOpenHere(`${review}?id=call%3Aexec-1`, pid, `/workspaces/${pid}/${page}`)).toBe('call:exec-1');
  }
});

test('other links keep their own way', () => {
  const page = `/workspaces/${pid}/agent`;
  expect(reviewItemToOpenHere(`${review}?id=${item}`, pid, review)).toBeNull();
  expect(reviewItemToOpenHere(`/workspaces/${other}/review?id=${item}`, pid, page)).toBeNull();
  expect(reviewItemToOpenHere(`https://example.com${review}?id=${item}`, pid, page)).toBeNull();
  for (const id of ['cr%3A1', 'question%3A1', '']) expect(reviewItemToOpenHere(`${review}?id=${id}`, pid, page)).toBeNull();
  expect(reviewItemToOpenHere(review, pid, page)).toBeNull();
});

test('a caller opens an item here only in its own workspace', () => {
  expect(openReviewItemHere(pid, item)).toBe(false);
  const leave = registerReviewItemHost(pid);
  expect(openReviewItemHere(other, item)).toBe(false);
  expect(openReviewItemHere(pid, item)).toBe(true);
  expect(useReviewItemStore.getState().itemId).toBe(item);
  leave();
  expect(useReviewItemStore.getState()).toEqual({ projectId: null, itemId: null });
});
