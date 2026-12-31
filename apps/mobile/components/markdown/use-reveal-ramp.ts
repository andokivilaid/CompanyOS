import { useEffect, useRef, useState } from 'react';
import { useReduceMotion } from '@/lib/ui/reduce-motion';

import { REVEAL_FADE_MS, revealRamp, type RevealRamp, type RevealStep } from '@/lib/markdown/reveal-fade';

/** Repaint gap while the edge settles and no new words arrive. */
const FADE_TICK_MS = 40;

function isAndroidRuntime(): boolean {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { Platform } = require('react-native') as { Platform?: { OS?: string } };
    return Platform?.OS === 'android';
  } catch {
    return false;
  }
}

/**
 * The fading edge of `text` while it streams, or null when nothing fades: the
 * text it mounted with, a finished message, Reduce Motion, or Android (where
 * skipping the 40 ms repaint loop cuts streaming renders roughly in half).
 */
export function useRevealRamp(text: string, streaming: boolean): RevealRamp | null {
  const reduceMotion = useReduceMotion();
  const [, repaint] = useState(0);
  const previous = useRef(text);
  const steps = useRef<RevealStep[]>([]);
  const base = useRef(text.length);
  const disabled = isAndroidRuntime() || reduceMotion;
  const now = disabled ? 0 : Date.now();

  if (disabled) {
    previous.current = text;
    steps.current = [];
    base.current = text.length;
  } else if (text !== previous.current) {
    if (!streaming || !text.startsWith(previous.current)) {
      steps.current = [];
      base.current = text.length;
    } else {
      const live = steps.current.filter((step) => now - step.at < REVEAL_FADE_MS);
      if (live.length < steps.current.length) {
        base.current = steps.current[steps.current.length - live.length - 1].length;
      }
      steps.current = [...live, { length: text.length, at: now }];
    }
    previous.current = text;
  }

  const ramp = disabled ? null : revealRamp(steps.current, text.length, base.current, now);
  const fading = ramp !== null;
  useEffect(() => {
    if (!fading) return;
    const timer = setTimeout(() => repaint((n) => n + 1), FADE_TICK_MS);
    return () => clearTimeout(timer);
  });
  return ramp;
}
