'use client';

import type { BotRun, BotRunStep } from '@kortix/sdk';
import { CaretRightIcon, CircleIcon, XCircleIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { useTranslations } from '../../i18n';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { DONE_ROW, DONE_TEXT } from '../../lib/done-text';
import { cn } from '../../lib/utils';
import { Disclosure, DisclosureContent, DisclosureTrigger } from '../../primitives/disclosure';
import Loading from '../../primitives/loading';
import { elapsedWords } from './work-progress';
import { TextShimmer } from '../../primitives/text-shimmer';

/** A step as the screen shows it: a finished task has no step in progress. */
export type ShownStepState = 'done' | 'now' | 'todo' | 'stopped';

export interface ShownStep {
  title: string;
  state: ShownStepState;
  /** How long a finished step took (ms). Absent: it is not done, or nobody saw it start. */
  ms?: number;
}

/** How long a step took, from the times the API stamped; undefined without both. */
function stepMs(step: BotRunStep): number | undefined {
  const ms = Date.parse(step.finished_at ?? '') - Date.parse(step.started_at ?? '');
  return Number.isNaN(ms) || ms < 1000 ? undefined : ms;
}

/**
 * A task's plan as the screen shows it. While the task runs, each step keeps
 * the state its session wrote. Once it is done, the step it was on counts as
 * done; once it failed, that step is where it stopped. Pure.
 */
export function shownSteps(run: Pick<BotRun, 'status'> & { steps?: readonly BotRunStep[] }): ShownStep[] {
  return (run.steps ?? []).map((step) => {
    if (step.status === 'completed') {
      const ms = stepMs(step);
      return { title: step.title, state: 'done', ...(ms === undefined ? {} : { ms }) };
    }
    if (step.status === 'pending') return { title: step.title, state: 'todo' };
    if (run.status === 'done') return { title: step.title, state: 'done' };
    return { title: step.title, state: run.status === 'failed' ? 'stopped' : 'now' };
  });
}

/** Steps done out of all, for "2 of 4 steps". Pure. */
export function stepProgress(steps: readonly ShownStep[]): { done: number; total: number } {
  return { done: steps.filter((step) => step.state === 'done').length, total: steps.length };
}

/**
 * The running count of sessions a task started itself (a `child` run whose
 * parent is the task's session). They show on the step in progress, not as
 * tasks of their own. Pure.
 */
export function workingSubagents(run: Pick<BotRun, 'session_id'>, runs: readonly BotRun[]): number {
  return runs.filter((other) => other.parent_session_id === run.session_id && other.status === 'running').length;
}

/**
 * The steps a long plan folds away: the finished steps before the one in
 * progress (all but the last when every step is done). Fewer than two fold
 * nothing: "1 earlier step" hides no more than it shows. Pure.
 */
export function foldSteps(steps: readonly ShownStep[]): { earlier: ShownStep[]; rest: ShownStep[] } {
  const firstOpen = steps.findIndex((step) => step.state !== 'done');
  const cut = firstOpen < 0 ? steps.length - 1 : firstOpen;
  if (cut < 2) return { earlier: [], rest: [...steps] };
  return { earlier: steps.slice(0, cut), rest: steps.slice(cut) };
}

/**
 * The steps a short view of a plan holds: at most `limit`, in order, always with the one in
 * progress and one after it. It stays on the first steps while they hold that one. Pure.
 */
export function stepWindow(steps: readonly ShownStep[], limit: number): { start: number; end: number } {
  if (steps.length <= limit) return { start: 0, end: steps.length };
  const firstOpen = steps.findIndex((step) => step.state !== 'done');
  const current = firstOpen < 0 ? steps.length - 1 : firstOpen;
  const start = Math.min(Math.max(0, current - (limit - 2)), steps.length - limit);
  return { start, end: start + limit };
}

const GLYPH: Record<ShownStepState, React.ReactNode> = {
  done: <SolidCheckIcon className="text-muted-foreground size-4" />,
  // The step in progress works: the same spinner as "Planning the steps…", so the working mark never changes family.
  now: <Loading className="size-3.5" />,
  todo: <CircleIcon className="text-muted-foreground/70 size-4" />,
  stopped: <XCircleIcon weight="fill" className="text-destructive size-4" />,
};

/** The mark of a step. The check fades in where the spinner was; a step that is done when the list opens is still. */
function StepMark({ state }: { state: ShownStepState }) {
  const [first] = useState(state);
  const hit = state === 'done' && first !== 'done';
  return (
    <span key={state} aria-hidden className={cn('flex', hit && 'motion-safe:animate-in motion-safe:fade-in-0 duration-(--duration-normal) ease-out')}>
      {GLYPH[state]}
    </span>
  );
}

/** A step's words: full ink in progress, quiet before and after it. */
const stepText = (state: ShownStepState) =>
  cn(
    'block text-sm leading-5 text-pretty break-words',
    state === 'now' ? 'text-foreground' : 'text-muted-foreground',
    state === 'done' && DONE_TEXT,
  );

/**
 * A task's plan as a checklist: done steps checked and quiet, the step in
 * progress in full ink behind the working spinner, with what it waits on beneath it ("1 subagent
 * working"), steps to do behind an empty circle. Each row keeps its place as
 * states change (keyed by position and title), so a step that finishes changes
 * its mark in place and nothing moves.
 */
export function BotTaskSteps({
  steps,
  subagents = 0,
  className,
  fold = false,
  limit,
  planning = false,
  times = false,
  onOpenStep,
}: {
  steps: readonly ShownStep[];
  subagents?: number;
  className?: string;
  /** Fold the finished steps before the one in progress under "N earlier steps" (`foldSteps`). */
  fold?: boolean;
  /** Show at most this many steps (`stepWindow`); "Show more" opens the rest. */
  limit?: number;
  /** No plan yet: one "Planning the steps…" row in place of the list. */
  planning?: boolean;
  /** Each finished step says how long it took, at the row's end. */
  times?: boolean;
  /** Opens the work of a step that is done or in progress. Absent: the steps are plain text. */
  onOpenStep?: () => void;
}) {
  const t = useTranslations('botPage.tasks');
  const [all, setAll] = useState(false);
  if (steps.length === 0) {
    if (!planning) return null;
    return (
      <div role="status" className={cn('flex gap-2.5', className)}>
        <span aria-hidden className="flex h-6 w-4 shrink-0 items-center justify-center">
          <Loading className="size-3.5" />
        </span>
        <TextShimmer className="py-0.5 text-sm leading-5">{t('planning')}</TextShimmer>
      </div>
    );
  }
  const short = limit === undefined ? null : stepWindow(steps, limit);
  const hidden = short ? steps.length - (short.end - short.start) : 0;
  const { earlier, rest } = fold ? foldSteps(steps) : { earlier: [], rest: short && !all ? steps.slice(short.start, short.end) : [...steps] };
  const offset = short && !all ? short.start : earlier.length;
  const row = (step: ShownStep, index: number) => (
    <li key={`${index}:${step.title}`} className={cn('flex gap-2.5', step.state === 'done' && DONE_ROW)}>
      <span role="img" aria-label={t(`step.${step.state}`)} className="flex h-6 w-4 shrink-0 items-center justify-center">
        <StepMark state={step.state} />
      </span>
      <div className="min-w-0 flex-1 py-0.5">
        {onOpenStep && step.state !== 'todo' ? (
          <button type="button" onClick={onOpenStep} className={cn(stepText(step.state), 'hover:text-foreground focus-visible:ring-ring max-w-full rounded-sm text-left outline-none focus-visible:ring-2')}>
            {step.title}
          </button>
        ) : (
          <p className={stepText(step.state)}>
            {step.title}
          </p>
        )}
        {step.state === 'now' && subagents > 0 ? (
          <p className="text-foreground/80 text-xs leading-5 tabular-nums">{t('subagents', { count: subagents })}</p>
        ) : null}
      </div>
      {times && step.ms !== undefined ? <span className="text-muted-foreground flex h-6 shrink-0 items-center text-xs tabular-nums">{elapsedWords(step.ms)}</span> : null}
    </li>
  );
  return (
    <div aria-label={t('stepsLabel', stepProgress(steps))} role="group" className={cn('flex flex-col gap-1', className)}>
      {earlier.length > 0 ? (
        <Disclosure transition={{ duration: 0.15, ease: 'easeOut' }}>
          <DisclosureTrigger>
            <button
              type="button"
              className="group/fold text-muted-foreground hover:text-foreground focus-visible:ring-ring flex h-6 w-fit items-center gap-2.5 rounded-sm text-sm transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
            >
              <span aria-hidden className="flex w-4 shrink-0 justify-center">
                <CaretRightIcon className="size-3.5 transition-transform duration-(--duration-fast) ease-out group-aria-expanded/fold:rotate-90 motion-reduce:transition-none" />
              </span>
              <span className="tabular-nums">{t('earlierSteps', { count: earlier.length })}</span>
            </button>
          </DisclosureTrigger>
          <DisclosureContent contentClassName="pt-1">
            <ol className="flex flex-col gap-1">{earlier.map(row)}</ol>
          </DisclosureContent>
        </Disclosure>
      ) : null}
      <ol className="flex flex-col gap-1">{rest.map((step, index) => row(step, offset + index))}</ol>
      {hidden > 0 ? (
        // On the words of the steps, past their marks.
        <button
          type="button"
          aria-expanded={all}
          onClick={() => setAll((open) => !open)}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring hit-area-2 ml-6.5 h-6 w-fit rounded-sm text-sm tabular-nums transition-colors duration-(--duration-fast) outline-none focus-visible:ring-2"
        >
          {all ? t('showLess') : t('showMore', { count: hidden })}
        </button>
      ) : null}
    </div>
  );
}
