/**
 * Less motion, one answer for the whole app: the phone's own setting, or
 * "Reduce animation" in Settings (`stores/motion-store.ts`).
 *
 * - `useReduceMotion()` in a component that picks its own motion. Never
 *   Reanimated's `useReducedMotion`: it reads the phone once at launch and
 *   knows nothing of the app's setting.
 * - `<ReduceMotionRoot />`, once at the app root: every `withTiming`,
 *   `withSpring` and entering/exiting animation left on its default
 *   (`ReduceMotion.System`) then jumps to its end.
 */
import * as React from 'react';
import * as Reanimated from 'react-native-reanimated';

import { useMotionStore } from '@/stores/motion-store';

// Read through the namespace: a bun test that stubs Reanimated without it still links.
const useSystemReduceMotion: () => boolean =
  typeof Reanimated.useReducedMotion === 'function' ? Reanimated.useReducedMotion : () => false;

export function useReduceMotion(): boolean {
  const system = useSystemReduceMotion();
  const chosen = useMotionStore((s) => s.reduceAnimation);
  return system || chosen;
}

const NO_TRANSITION = { animation: 'none' } as const;
const STACK_TRANSITION = {} as const;

/** Spread last into a native stack's `screenOptions`: pages swap in place under less motion. */
export function useStackMotion(): { readonly animation?: 'none' } {
  return useReduceMotion() ? NO_TRANSITION : STACK_TRANSITION;
}

export function ReduceMotionRoot() {
  const chosen = useMotionStore((s) => s.reduceAnimation);
  // Mounted only while on: off means the phone's setting, which Reanimated reads by itself.
  return chosen ? <Reanimated.ReducedMotionConfig mode={Reanimated.ReduceMotion.Always} /> : null;
}
