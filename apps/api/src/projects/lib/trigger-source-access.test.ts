/**
 * A trigger PATCH checks the source of a trigger it turns on
 * (`patchNeedsSourceCheck`). "On" is what the PATCH stores: the `enabled` of
 * the draft (`parseTriggerDraft`). kortix.yaml's reading
 * (`triggerEntryEnabled`) reads "off", "no", "0" and 0 as off, and the draft
 * stores each of them as on: a check by that reading let such a PATCH turn a
 * paused trigger on unchecked. The route also refuses an `enabled` that is
 * not a boolean (integration-trigger-declared-capability-http.test.ts).
 */
import { describe, expect, test } from 'bun:test';
import { parseTriggerDraft } from './trigger-draft';
import { patchNeedsSourceCheck } from './trigger-source-access';

const VALUES: unknown[] = ['off', 'no', '0', 0, 'false', 'FALSE', true, false, 'true', 'on', 'yes', 1, null];

/** A log trigger that hears every event. */
const BODY = { name: 'Everything', type: 'log', events: ['*'], prompt_template: 'Look at {{ event.type }}', agent: 'builder' };

/** The `enabled` a PATCH that sends `value` stores. */
function stored(value: unknown): boolean {
  const draft = parseTriggerDraft({ ...BODY, enabled: value }, { existingSlug: 'everything' });
  if ('error' in draft) throw new Error(draft.error);
  return draft.enabled;
}

describe('patchNeedsSourceCheck: a PATCH of enabled alone', () => {
  test.each(VALUES)('a paused trigger, enabled %p: the check runs exactly when the PATCH stores the trigger on', (value) => {
    expect(patchNeedsSourceCheck({ enabled: value }, { enabled: false })).toBe(stored(value));
  });

  test.each(VALUES)('a trigger that is on, enabled %p: no check', (value) => {
    expect(patchNeedsSourceCheck({ enabled: value }, { enabled: true })).toBe(false);
  });
});
