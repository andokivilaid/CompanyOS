'use client';

import { CaretRightIcon } from '@phosphor-icons/react';
import { formatDuration } from '@kortix/sdk';
import { createContext } from 'react';
import { Disclosure, DisclosureTrigger } from '../../primitives/disclosure';
import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';

/**
 * True over a turn's steps (`TurnToolBlocks`). Each run of steps keeps its own closed line,
 * worded as what it did ("Ran 9 commands, read 2 files"), so a turn reads like the agent's
 * narration with one line of work between sentences, the way Claude.ai draws it (KRTX-5238).
 */
export const WorkFoldContext = createContext(false);

/**
 * The "Worked for 2m 14s" line over a finished turn's work, when the reader turned on "Fold
 * finished work" in Appearance (`foldFinishedWork`). The line owns no content: `TurnToolBlocks`
 * keeps every segment in one keyed list and hides the folded ones while the line is closed, so
 * nothing remounts on a toggle and a run of steps the reader opened stays open.
 */
export function TurnWorkFold({
  durationMs,
  open,
  onToggle,
  controls,
}: {
  /** `sessionTurnDurationMs(turn)`; `null` reads "Worked". */
  durationMs: number | null;
  open: boolean;
  onToggle: () => void;
  /** The ids of the folded segments, space-separated, for `aria-controls`. An agent run's fold
   *  spans several turns and names none, so the trigger omits the attribute. */
  controls?: string;
}) {
  const t = useTranslations('thread');
  const duration = durationMs == null ? '' : formatDuration(durationMs);
  // A `Disclosure`, the same primitive every run of steps under it uses, so the line opens with
  // the same trigger semantics (`aria-expanded`, Enter and Space) and the same caret. The folded
  // segments are not its content: they sit between the turn's own words, so `TurnToolBlocks`
  // keeps them in place and reveals them with `WORK_FOLD_REVEAL`.
  return (
    <Disclosure open={open} onOpenChange={onToggle} className="group/work self-start">
      <DisclosureTrigger>
        <button
          type="button"
          data-testid="turn-work-fold"
          aria-controls={controls}
          className={cn(
            'text-muted-foreground hover:text-foreground flex min-w-0 cursor-pointer items-center gap-2',
            'focus-visible:ring-ring/50 rounded-md text-left text-sm transition-colors focus-visible:ring-2 focus-visible:outline-none',
          )}
        >
          <span className="min-w-0 truncate tabular-nums">{duration ? t('workedFor', { duration }) : t('worked')}</span>
          <CaretRightIcon
            aria-hidden
            className={cn(
              'text-muted-foreground group-hover/work:text-foreground size-3.5 flex-none transition-[transform,color] duration-150 ease-out',
              'group-data-[state=open]/work:rotate-90',
            )}
          />
        </button>
      </DisclosureTrigger>
    </Disclosure>
  );
}

/**
 * A folded segment's entrance when the "Worked for" line opens: opacity and a 4px rise, no
 * height animation, so the rows below move once and nothing reflows frame by frame. Reduced
 * motion keeps the fade and drops the rise. Closing is instant (`hidden`): an exit the reader
 * asked for does not make them wait.
 */
export const WORK_FOLD_REVEAL =
  'animate-in fade-in-0 motion-safe:slide-in-from-top-1 [animation-duration:200ms] [animation-timing-function:cubic-bezier(0.23,1,0.32,1)]';
