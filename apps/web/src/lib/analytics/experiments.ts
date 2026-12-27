'use client';

import { useEffect, useState } from 'react';

import { useAuth } from '@/features/providers/auth-provider';

import { getPostHog } from './posthog-client';

/**
 * The web's PostHog experiments: one multivariate flag each, defined with its
 * experiment in `infra/posthog/experiments.tf`. A screen asks for its arm with
 * `useExperimentVariant`; nothing else reads a flag.
 *
 * - The arm is the signed-in person's: it is read only once PostHog holds the
 *   person's own id, never an anonymous id that `identify` replaces later.
 * - Reading the arm is the exposure (`$feature_flag_called`). Ask only on the
 *   screen the experiment changes, with `enabled` false everywhere else, so
 *   people the experiment never reaches are not counted.
 * - Flags that have not answered in `FLAG_WAIT_MS` give no arm: the screen
 *   shows control, and the person is not exposed.
 * - One page load decides once per flag, so two screens never disagree.
 * - A tester forces an arm in one browser, on any host, after signing in (an
 *   identity change clears `kortix:` keys), then reloads:
 *   `localStorage.setItem('kortix:experiment:<flag>', '<variant>')`. A forced
 *   arm reads no flag, so it sends no exposure and the tester never counts.
 * - No PostHog on the host (local, self-host) and nothing forced: no arm.
 */
export const EXPERIMENTS = {
  /** A new person's setup as one chat that ends on the trial card, against the setup steps. */
  signupChat: { flag: 'signup-chat', variants: ['control', 'chat'] },
} as const satisfies Record<string, Experiment>;

type Experiment = { flag: string; variants: readonly string[] };
export type ExperimentKey = keyof typeof EXPERIMENTS;
export type ExperimentVariant<K extends ExperimentKey> = (typeof EXPERIMENTS)[K] extends {
  variants: readonly (infer V)[];
}
  ? V
  : never;

/** The `localStorage` key prefix that forces a variant in one browser. */
export const EXPERIMENT_OVERRIDE_PREFIX = 'kortix:experiment:';

/** How long a screen waits for the person's flags before it shows control, unexposed. */
const FLAG_WAIT_MS = 4_000;

/** The arm this page load decided, by flag. */
const decided = new Map<string, string | null>();
/** The decision in flight, by flag. */
const deciding = new Map<string, Promise<string | null>>();

function forcedVariant(flag: string): string | null {
  try {
    return window.localStorage.getItem(`${EXPERIMENT_OVERRIDE_PREFIX}${flag}`);
  } catch {
    return null;
  }
}

/** What deciding an arm needs from the PostHog client. */
export type FlagClient = {
  onFeatureFlags: (callback: () => void) => () => void;
  get_distinct_id: () => string;
  getFeatureFlag: (flag: string) => string | boolean | undefined;
};

/**
 * The person's arm, read from `posthog` once it holds flags for `userId`:
 * the read sends the exposure. Null when the flag names no arm, or when no such
 * flags arrive in `waitMs`, or without a client. A variant a tester forced
 * wins and reads no flag.
 */
export function readVariant(
  posthog: FlagClient | null,
  flag: string,
  userId: string,
  waitMs = FLAG_WAIT_MS,
): Promise<string | null> {
  const forced = forcedVariant(flag);
  if (forced) return Promise.resolve(forced);
  if (!posthog) return Promise.resolve(null);
  return new Promise((resolve) => {
    let done = false;
    let unsubscribe = () => {};
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      unsubscribe();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), waitMs);
    // Runs at once when the flags are in, and again after every reload of them (`identify`).
    unsubscribe = posthog.onFeatureFlags(() => {
      // Flags for an anonymous id, before `identify`, can name another arm.
      if (posthog.get_distinct_id() !== userId) return;
      const value = posthog.getFeatureFlag(flag);
      finish(typeof value === 'string' ? value : null);
    });
    if (done) unsubscribe();
  });
}

function decide(flag: string, userId: string): Promise<string | null> {
  const known = deciding.get(flag);
  if (known) return known;
  const decision = getPostHog()
    .then((posthog) => readVariant(posthog, flag, userId))
    .catch(() => null)
    .then((value) => {
      decided.set(flag, value);
      return value;
    });
  deciding.set(flag, decision);
  return decision;
}

/**
 * The signed-in person's arm of an experiment. `variant` is null for control's
 * screen: not enabled, no arm, or a value the experiment does not name.
 * `deciding`: the arm is not known yet. A screen the experiment replaces whole
 * waits for it, so control never shows for a moment first.
 */
export function useExperimentVariant<K extends ExperimentKey>(
  key: K,
  { enabled = true }: { enabled?: boolean } = {},
): { variant: ExperimentVariant<K> | null; deciding: boolean } {
  const { flag, variants }: Experiment = EXPERIMENTS[key];
  const { user } = useAuth();
  const userId = user?.id ?? null;
  // `undefined`: not decided yet.
  const [variant, setVariant] = useState<string | null | undefined>(() => decided.get(flag));

  useEffect(() => {
    if (!enabled || !userId) return;
    let live = true;
    void decide(flag, userId).then((value) => {
      if (live) setVariant(value);
    });
    return () => {
      live = false;
    };
  }, [enabled, flag, userId]);

  if (!enabled) return { variant: null, deciding: false };
  return {
    variant: variants.includes(variant ?? '') ? (variant as ExperimentVariant<K>) : null,
    deciding: variant === undefined,
  };
}
