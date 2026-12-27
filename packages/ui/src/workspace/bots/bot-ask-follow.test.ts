import { afterEach, beforeEach, describe, expect, jest, test } from 'bun:test';
import { qk } from '@kortix/sdk/react';
import { QueryClient } from '@tanstack/react-query';

import { askLeft, FOLLOW_MAX_MS, FOLLOW_READ_MS, followDecision } from './bot-ask-follow';

const page = (...messages: { author: 'agent' | 'person'; seq: number }[]) => ({ pages: [{ messages }], pageParams: [null] });

describe('askLeft', () => {
  test('an ask that is gone has left, also when another took its place', () => {
    expect(askLeft(['ask:1'], [])).toBe(true);
    expect(askLeft(['ask:1'], ['ask:2'])).toBe(true);
  });
  test('a new ask, or the same ones, is no decision', () => {
    expect(askLeft([], ['ask:1'])).toBe(false);
    expect(askLeft(['ask:1'], ['ask:2', 'ask:1'])).toBe(false);
  });
});

describe('followDecision', () => {
  beforeEach(() => void jest.useFakeTimers());
  afterEach(() => void jest.useRealTimers());

  function chat() {
    const client = new QueryClient();
    const key = qk.project.botMessages('p', 'b');
    client.setQueryData(key, page({ author: 'agent', seq: 4 }));
    const reads: unknown[] = [];
    client.invalidateQueries = (async (filters: { queryKey: unknown }) => void reads.push(filters.queryKey)) as never;
    return { client, key, reads };
  }

  test('reads the chat and its messages until the Agent answers', () => {
    const { client, key, reads } = chat();
    followDecision(client, 'p', 'b');
    jest.advanceTimersByTime(FOLLOW_READ_MS * 2);
    expect(reads).toEqual([qk.project.botChat('p', 'b'), key, qk.project.botChat('p', 'b'), key]);
    client.setQueryData(key, page({ author: 'agent', seq: 4 }, { author: 'agent', seq: 5 }));
    jest.advanceTimersByTime(FOLLOW_MAX_MS);
    expect(reads).toHaveLength(4);
  });

  test("the person's own message is no answer", () => {
    const { client, key, reads } = chat();
    followDecision(client, 'p', 'b');
    client.setQueryData(key, page({ author: 'agent', seq: 4 }, { author: 'person', seq: 5 }));
    jest.advanceTimersByTime(FOLLOW_READ_MS);
    expect(reads).toHaveLength(2);
  });

  test('gives up after its limit, and stops when asked', () => {
    const { client, reads } = chat();
    followDecision(client, 'p', 'b');
    jest.advanceTimersByTime(FOLLOW_MAX_MS * 3);
    expect(reads).toHaveLength((FOLLOW_MAX_MS / FOLLOW_READ_MS) * 2);
    reads.length = 0;
    followDecision(client, 'p', 'b')();
    jest.advanceTimersByTime(FOLLOW_MAX_MS);
    expect(reads).toHaveLength(0);
  });
});
