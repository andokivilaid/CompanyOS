import { expect, mock, test } from 'bun:test';

let active = 0;
let peak = 0;
let reads = 0;
let failNext = false;
const releases: Array<() => void> = [];
const events: string[] = [];
mock.module('../config', () => ({ config: {
  DATABASE_URL: 'postgres://unused', POSTHOG_PROJECT_KEY: 'test-key',
  POSTHOG_HOST: 'http://unused', INTERNAL_KORTIX_ENV: 'dev', KORTIX_LOCAL_DEV: true,
} }));
mock.module('./db', () => ({ db: { execute: async () => {
  reads += 1;
  active += 1;
  peak = Math.max(peak, active);
  await new Promise<void>((resolve) => releases.push(resolve));
  active -= 1;
  if (failNext) {
    failNext = false;
    throw new Error('lookup unavailable');
  }
  return [{ email: 'person@kortix.ai' }];
} } }));
mock.module('posthog-node', () => ({ PostHog: class {
  capture(input: { event: string }) { events.push(input.event); }
} }));
const { captureProductEvent } = await import('./product-analytics');
const user = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('bulk analytics never fills the request pool with staff lookups', async () => {
  for (let n = 1; n <= 100; n += 1) {
    captureProductEvent({ userId: user(n), event: 'user_logged_in' });
  }
  expect(events.filter((event) => event === 'user_logged_in')).toHaveLength(100);
  expect(peak).toBe(1);
  releases.splice(0).forEach((resolve) => resolve());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(events).toContain('$set');
  captureProductEvent({ userId: user(1), event: 'user_logged_in' });
  expect(reads).toBe(1);
  captureProductEvent({ userId: user(2), event: 'user_logged_in' });
  expect(reads).toBe(2);
  releases.splice(0).forEach((resolve) => resolve());
  await new Promise((resolve) => setTimeout(resolve, 0));
  failNext = true;
  captureProductEvent({ userId: user(3), event: 'user_logged_in' });
  releases.splice(0).forEach((resolve) => resolve());
  await new Promise((resolve) => setTimeout(resolve, 0));
  captureProductEvent({ userId: user(3), event: 'user_logged_in' });
  expect(reads).toBe(4);
  expect(peak).toBe(1);
  releases.splice(0).forEach((resolve) => resolve());
  await new Promise((resolve) => setTimeout(resolve, 0));
});
