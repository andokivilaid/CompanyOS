import { beforeEach, expect, mock, test } from 'bun:test';
import { configureKortix } from '../../http/config';
import { getReviewPolicy, updateReviewPolicy, type ReviewPolicy } from './review-policy';

let calls: { url: string; method: string; body: unknown }[] = [];
let nextResponse: { status: number; body: unknown } = { status: 200, body: {} };

beforeEach(() => {
  calls = [];
  globalThis.fetch = mock(async (url: unknown, opts: { method?: string; body?: string } = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : undefined });
    return new Response(JSON.stringify(nextResponse.body), {
      status: nextResponse.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
});

configureKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });

const OFF: ReviewPolicy = { reminders: true, stale_dismiss_days: 7 };

test('getReviewPolicy GETs the workspace review policy', async () => {
  nextResponse = { status: 200, body: { review_policy: OFF } };
  const policy = await getReviewPolicy('P1');
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/review-policy', method: 'GET', body: undefined });
  expect(policy).toEqual(OFF);
});

test('updateReviewPolicy PATCHes only the keys it is given and returns the stored policy', async () => {
  nextResponse = { status: 200, body: { review_policy: { ...OFF, stale_dismiss_days: 14 } } };
  const policy = await updateReviewPolicy('P1', { stale_dismiss_days: 14 });
  expect(calls[0]).toEqual({ url: 'http://test.local/workspaces/P1/review-policy', method: 'PATCH', body: { stale_dismiss_days: 14 } });
  expect(policy.stale_dismiss_days).toBe(14);
});

test('updateReviewPolicy throws the server refusal', async () => {
  nextResponse = { status: 400, body: { error: '`reminders` must be true or false.', code: 'REVIEW_POLICY_INVALID' } };
  await expect(updateReviewPolicy('P1', { reminders: 'yes' as never })).rejects.toThrow('must be true or false');
});

test('kortix.project(id).review.policy() and .updatePolicy() bind the workspace id', async () => {
  const { createKortix } = await import('../../client/kortix');
  const kortix = createKortix({ backendUrl: 'http://test.local', getToken: async () => 'tok' });
  nextResponse = { status: 200, body: { review_policy: OFF } };
  await kortix.project('P2').review.policy();
  expect(calls.at(-1)).toMatchObject({ url: 'http://test.local/workspaces/P2/review-policy', method: 'GET' });
  await kortix.project('P2').review.updatePolicy({ reminders: false });
  expect(calls.at(-1)).toEqual({ url: 'http://test.local/workspaces/P2/review-policy', method: 'PATCH', body: { reminders: false } });
});
