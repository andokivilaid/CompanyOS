'use client';

import type { BotRun, BotRunStep } from '@kortix/sdk';
import { useEffect, useState } from 'react';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { BotTaskSteps, shownSteps } from './bot-task-steps';
import { elapsedWords, LONG_STEP_MS, TIMER_AFTER_MS } from './work-progress';

/** Milliseconds since `since`, once a second; null without a start. */
function useElapsed(since: string | null | undefined): number | null {
  const start = since ? Date.parse(since) : Number.NaN;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (Number.isNaN(start)) return;
    const timer = setInterval(() => setNow(Date.now()), 1_000);
    return () => clearInterval(timer);
  }, [start]);
  return Number.isNaN(start) ? null : Math.max(0, now - start);
}

/** When `value` last changed, as the reader saw it (ms). */
function useChangedAt(value: string): number {
  const [state, setState] = useState(() => ({ value, at: Date.now() }));
  if (state.value !== value) setState({ value, at: Date.now() });
  return state.at;
}

/**
 * How long the work runs, after its words: " · 24s" once it is worth saying
 * (`TIMER_AFTER_MS`). `step`: the words of the step the line names; the same
 * ones for a minute read "still on this step · 1m 20s". Its own component, so
 * the clock draws these few letters again and not the row.
 */
export function WorkClock({ since, step }: { since: string | undefined; step?: string }) {
  const t = useTranslations('botPage.chat.progress');
  const elapsed = useElapsed(since);
  const changedAt = useChangedAt(step ?? '');
  if (elapsed === null || elapsed < TIMER_AFTER_MS) return null;
  const onStep = step === undefined ? 0 : Math.min(elapsed, Date.now() - changedAt);
  return (
    <span data-testid="work-clock" aria-hidden className="text-muted-foreground shrink-0 text-xs whitespace-nowrap tabular-nums">
      {onStep >= LONG_STEP_MS ? `· ${t('stillOnStep')} · ${elapsedWords(onStep)}` : `· ${elapsedWords(elapsed)}`}
    </span>
  );
}

/** The curved line that ties a line to the message above it. `next`: a further line, joined to the one before it. */
export function LineHook({ next = false }: { next?: boolean }) {
  return <span aria-hidden className={cn('border-foreground/20 w-3 shrink-0 self-start rounded-bl-lg border-b border-l', next ? '-mt-6 h-9' : '-mt-2.5 h-5.5')} />;
}

/** The steps a plan shows before "Show more". */
const PLAN_STEPS = 5;

/**
 * The plan of a session, in its conversation: every step, a finished one checked. It scrolls with the messages, and it is as wide as its words, never wider than the column.
 * `status`: what the session does now, so a step left open spins only while it works.
 */
export function PlanCard({ steps, status }: { steps: readonly BotRunStep[]; status: BotRun['status'] }) {
  if (steps.length === 0) return null;
  return (
    <div data-testid="plan-card" className="bg-secondary w-fit max-w-full rounded-2xl px-4 py-3 text-left">
      <BotTaskSteps steps={shownSteps({ status, steps })} limit={PLAN_STEPS} />
    </div>
  );
}

/** A quiet control of the line under a reply. */
export const QUIET_LINE =
  'text-muted-foreground hover:text-foreground data-[state=open]:text-foreground focus-visible:ring-ring duration-fast flex h-6 max-w-full min-w-0 items-center gap-1.5 rounded-md px-1 text-xs tabular-nums transition-colors outline-none focus-visible:ring-2';
