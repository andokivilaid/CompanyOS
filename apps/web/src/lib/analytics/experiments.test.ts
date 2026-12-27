/**
 * How a screen gets a person's experiment arm (`readVariant`). The read is
 * the exposure, so it must happen once, for the signed-in person, and never
 * for flags PostHog loaded for an anonymous id.
 */
import { beforeEach, expect, test } from 'bun:test';

import { EXPERIMENT_OVERRIDE_PREFIX, type FlagClient, readVariant } from './experiments';

const FLAG = 'synthetic-experiment';
const PERSON = 'synthetic-user';

/** A PostHog client whose flags arrive when the test says so. */
function fakeClient(flags: Record<string, string | boolean>) {
  let distinctId = 'synthetic-anonymous-id';
  const listeners = new Set<() => void>();
  const reads: string[] = [];
  const client: FlagClient = {
    onFeatureFlags: (callback) => {
      listeners.add(callback);
      return () => listeners.delete(callback);
    },
    get_distinct_id: () => distinctId,
    getFeatureFlag: (flag) => {
      reads.push(flag);
      return flags[flag];
    },
  };
  return {
    client,
    reads,
    listeners,
    /** Flags loaded for `id`: every listener hears it. */
    load(id: string) {
      distinctId = id;
      for (const listener of [...listeners]) listener();
    },
  };
}

beforeEach(() => {
  globalThis.localStorage.clear();
  Object.defineProperty(globalThis, 'window', {
    value: { localStorage: globalThis.localStorage },
    configurable: true,
  });
});

test('the arm is read once, for the signed-in person, never from flags of an anonymous id', async () => {
  const posthog = fakeClient({ [FLAG]: 'test_arm' });
  const arm = readVariant(posthog.client, FLAG, PERSON);
  posthog.load('synthetic-anonymous-id');
  expect(posthog.reads).toEqual([]);
  posthog.load(PERSON);
  expect(await arm).toBe('test_arm');
  expect(posthog.reads).toEqual([FLAG]);
  // Done: a later flag reload reads (and exposes) nothing more.
  posthog.load(PERSON);
  expect(posthog.reads).toEqual([FLAG]);
  expect(posthog.listeners.size).toBe(0);
});

test('flags that are already in answer at once', async () => {
  const posthog = fakeClient({ [FLAG]: 'control' });
  const ready: FlagClient = {
    ...posthog.client,
    get_distinct_id: () => PERSON,
    onFeatureFlags: (callback) => {
      callback();
      return () => {};
    },
  };
  expect(await readVariant(ready, FLAG, PERSON)).toBe('control');
});

test('an inactive flag, or flags that never arrive, give no arm and no exposure', async () => {
  const inactive = fakeClient({ [FLAG]: false });
  const arm = readVariant(inactive.client, FLAG, PERSON);
  inactive.load(PERSON);
  expect(await arm).toBeNull();

  const silent = fakeClient({ [FLAG]: 'test_arm' });
  expect(await readVariant(silent.client, FLAG, PERSON, 0)).toBeNull();
  expect(silent.reads).toEqual([]);
  expect(silent.listeners.size).toBe(0);
});

test('a variant forced in this browser wins on every host and reads no flag', async () => {
  expect(await readVariant(null, FLAG, PERSON)).toBeNull();
  globalThis.localStorage.setItem(`${EXPERIMENT_OVERRIDE_PREFIX}${FLAG}`, 'test_arm');
  expect(await readVariant(null, FLAG, PERSON)).toBe('test_arm');
  // Where PostHog runs, the forced arm still wins, and no read sends an exposure.
  const posthog = fakeClient({ [FLAG]: 'control' });
  posthog.load(PERSON);
  expect(await readVariant(posthog.client, FLAG, PERSON)).toBe('test_arm');
  expect(posthog.reads).toEqual([]);
});
