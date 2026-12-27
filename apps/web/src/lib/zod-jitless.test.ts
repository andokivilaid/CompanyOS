import { expect, test } from 'bun:test';

// Static imports run in order: the setting comes first, as in `instrumentation-client.ts`.
import './zod-jitless';
import { config } from 'zod';

test('zod starts jitless, so a page never reports its eval test to the CSP', () => {
  expect(config().jitless).toBe(true);
});
