import type { BotRunStep } from '@kortix/sdk';

/**
 * The pure words behind every line of live progress: how long work runs, and
 * where it stands in its plan. No React: the tests read them directly.
 */

/** Work names its time once it runs this long; a shorter wait needs no clock (ms). */
export const TIMER_AFTER_MS = 10_000;
/** One step this long gets "still on this step": the reader learns that nothing froze (ms). */
export const LONG_STEP_MS = 60_000;

/** `24s`, `1m 20s`, `1h 4m`: how long something took or runs; the smaller part is left out when it is zero. Pure. */
export function elapsedWords(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const pair = (big: number, bigUnit: string, small: number, smallUnit: string) => (small > 0 ? `${big}${bigUnit} ${small}${smallUnit}` : `${big}${bigUnit}`);
  if (minutes < 60) return pair(minutes, 'm', seconds % 60, 's');
  return pair(Math.floor(minutes / 60), 'h', minutes % 60, 'm');
}

/** Where running work stands in its plan. */
export interface PlanPlace {
  /** The step in progress, else the next one to do. */
  current: string;
  /** Its place, from 1. */
  number: number;
  total: number;
}

/** The place of running work in its plan; null without a plan, or once every step is done. Pure. */
export function planPlace(steps: readonly BotRunStep[] | undefined): PlanPlace | null {
  if (!steps?.length) return null;
  const working = steps.findIndex((step) => step.status === 'in_progress');
  const at = working >= 0 ? working : steps.findIndex((step) => step.status !== 'completed');
  if (at < 0) return null;
  return { current: steps[at]!.title, number: at + 1, total: steps.length };
}
