'use client';

import type { ApiReviewItem, ChangeRequest } from '@kortix/sdk';
import { useMemo } from 'react';
import { create } from 'zustand';
import { persist } from 'zustand/middleware';

import { createSafeJSONStorage } from '../../internal/lib/storage/managed-storage';
import { registerPersistedStore, resetPersistedStore } from '../../internal/stores/persisted-store-registry';

const MAX_HIDDEN = 200;

/** Finished work as the review card counts it. `id`: `review:<id>` or `cr:<id>`; `at`: when it began to wait (ISO). */
export interface WaitingReview {
  id: string;
  at: string;
}

interface ReviewCardState {
  /** What the person closed on the card, newest last: its id and the version's time. */
  hidden: WaitingReview[];
  hide: (reviews: readonly WaitingReview[]) => void;
}

export const useReviewCardStore = create<ReviewCardState>()(
  persist(
    (set) => ({
      hidden: [],
      hide: (reviews) =>
        set((state) => {
          const ids = new Set(reviews.map((review) => review.id));
          return { hidden: [...state.hidden.filter((review) => !ids.has(review.id)), ...reviews.map(({ id, at }) => ({ id, at }))].slice(-MAX_HIDDEN) };
        }),
    }),
    { name: 'kortix-review-card', storage: createSafeJSONStorage() },
  ),
);
registerPersistedStore('kortix-review-card', () => resetPersistedStore(useReviewCardStore));

/** A submitted output waits from its newest version. Pure. */
export function reviewOfOutput(output: { id: string; item?: ApiReviewItem }): WaitingReview {
  const submitted = output.item?.metadata.work?.events.findLast((event) => event.kind === 'submitted')?.at;
  return { id: `review:${output.id}`, at: submitted ?? output.item?.created_at ?? '' };
}
export const reviewOfRequest = (request: ChangeRequest): WaitingReview => ({ id: `cr:${request.cr_id}`, at: request.created_at });

/**
 * Whether finished work still asks in the chat. It asks once: a message the
 * person sent after it arrived moves the chat on, and the card's × closes it
 * for good. It keeps its row in Needs you and in Review. A new version of the
 * work (a later `at`) asks again. `sentAt`: when the person last wrote (ISO). Pure.
 */
export function reviewAsks(review: WaitingReview, hidden: readonly WaitingReview[], sentAt: string | null): boolean {
  const at = Date.parse(review.at);
  if (sentAt !== null && at <= Date.parse(sentAt)) return false;
  return !hidden.some((entry) => entry.id === review.id && at <= Date.parse(entry.at));
}

/** The work of `items` that the card at the end of the chat asks about now. */
export function useAskingReviews<T>(items: readonly T[], reviewOf: (item: T) => WaitingReview, sentAt: string | null): T[] {
  const hidden = useReviewCardStore((state) => state.hidden);
  return useMemo(() => items.filter((item) => reviewAsks(reviewOf(item), hidden, sentAt)), [items, reviewOf, hidden, sentAt]);
}
