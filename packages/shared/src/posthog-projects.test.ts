/**
 * Which PostHog key a deployment may send with: the guard that keeps dev and
 * staging events out of the production project, and customer events out of
 * the dev project.
 */
import { describe, expect, test } from 'bun:test';

import { POSTHOG_DEV_KEY, POSTHOG_PRODUCTION_KEY, posthogKeyAllowed } from './posthog-projects';

describe('posthogKeyAllowed', () => {
  test('the two projects have different keys', () => {
    expect(POSTHOG_DEV_KEY).not.toBe(POSTHOG_PRODUCTION_KEY);
    expect(POSTHOG_DEV_KEY.startsWith('phc_')).toBe(true);
  });

  test('every environment except production refuses the production key', () => {
    for (const environment of ['dev', 'staging', 'local', 'preview'] as const) {
      expect(posthogKeyAllowed(environment, POSTHOG_PRODUCTION_KEY)).toBe(false);
      expect(posthogKeyAllowed(environment, POSTHOG_DEV_KEY)).toBe(true);
    }
  });

  test('production refuses the dev key', () => {
    expect(posthogKeyAllowed('production', POSTHOG_PRODUCTION_KEY)).toBe(true);
    expect(posthogKeyAllowed('production', POSTHOG_DEV_KEY)).toBe(false);
  });
});
