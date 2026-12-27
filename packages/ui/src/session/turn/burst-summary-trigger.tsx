import { DisclosureTrigger } from '../../primitives/disclosure';
import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { TextShimmer } from '../../primitives/text-shimmer';
import { cn } from '../../lib/utils';
import { CaretRightIcon } from '@phosphor-icons/react';
import { formatDuration } from '@kortix/sdk';
import { useEffect, useState } from 'react';

/**
 * Static class strings per scope. Tailwind named groups match ANY ancestor, so
 * the turn's "Worked for" row (`group/work`) cannot share `group/burst`: its
 * open state would rotate every burst caret nested inside it.
 */
const CARET_SCOPE = {
  burst: 'group-hover/burst:text-foreground group-data-[state=open]/burst:rotate-90',
  work: 'group-hover/work:text-foreground group-data-[state=open]/work:rotate-90',
} as const;

const SUMMARY_LINE = 'text-muted-foreground flex w-full items-center gap-2 text-left text-sm';

export function BurstSummaryTrigger({
  bare,
  running,
  title,
  scope = 'burst',
  live,
}: {
  bare: boolean;
  running: boolean;
  title: string;
  /** The turn's live line (`LiveStepsContext`): the dots, the work so far and the current step,
   *  and the turn's time since `startedAt` (epoch ms, from the server). */
  live?: { sessionId: string; label: string; startedAt?: number | null };
  /** The named group of the enclosing `Disclosure` root. */
  scope?: 'burst' | 'work';
}) {
  return (
    <>
      {/* Summary line. Muted against the primary-weight step text below it, so
			    the eye lands on the work rather than the label for the work. The
			    caret trails the title instead of leading it — a leading glyph would
			    sit in the same gutter the step icons occupy and read as a step. */}
      {/* One child only: DisclosureTrigger clones each child into its own
			    clickable node, so title + caret as siblings stack as separate rows. */}
      {/* Slot 0 stays a `DisclosureTrigger` even when bare, and slot 1 stays a
          `DisclosureContent`. A burst grows from 1 step to 2 mid-stream, and
          React tears down a subtree whose element type changes at the same
          position — which would snap shut a row the reader had just opened and
          throw away the tool renderer's own scroll state. So bare swaps the
          trigger's CONTENTS for an empty node, never the node itself. */}
      <DisclosureTrigger className="select-none">
        {bare ? (
          <div className="hidden" aria-hidden />
        ) : (
          <div
            className={cn(
              SUMMARY_LINE,
              'hover:text-foreground cursor-pointer transition-colors',
            )}
          >
            {/* Shimmer while the burst works, which is how every row inside it
                already says "still going" — one running vocabulary per surface. */}
            {/* The ramp is pinned to `--muted-foreground`: `TextShimmer` sets
                `text-transparent` and paints its own hard-coded `#a1a1aa`→`#000`
                (`text-shimmer.tsx`), discarding the inherited muted tone — at the
                sweep peak this label would be the highest-contrast text in the
                burst, above the `text-foreground/80` rows it names, inverting the
                hierarchy the comment above sets out. The `dark:` twins are not
                redundant: `text-shimmer.tsx` sets them, so an unmatched override
                loses in dark mode. `tabular-nums` on both branches because the
                count increments live during a run. */}
            {live ? <SessionDotMatrix sessionId={live.sessionId} size={14} className="shrink-0" /> : null}
            {running ? (
              <TextShimmer
                className={cn(
                  'min-w-0 truncate tabular-nums',
                  '[--base-color:color-mix(in_oklch,var(--muted-foreground)_55%,transparent)] [--base-gradient-color:var(--muted-foreground)]',
                  'dark:[--base-color:color-mix(in_oklch,var(--muted-foreground)_55%,transparent)] dark:[--base-gradient-color:var(--muted-foreground)]',
                )}
              >
                {live ? live.label : title}
              </TextShimmer>
            ) : (
              <span className="min-w-0 truncate tabular-nums">{title}</span>
            )}
            {/* The caret answers the pointer on its own, driven by its scope's group.
                The row's `hover:text-muted-foreground` reaches only the title, and
                the title is `text-transparent` for the whole time the burst runs —
                which, because a running burst is forced open, is the state a
                reader meets most. Without this the most-seen state of a clickable
                row has no hover response at all. */}
            {live?.startedAt != null ? <LiveElapsed startedAt={live.startedAt} /> : null}
            <CaretRightIcon
              className={cn(
                'text-muted-foreground size-3.5 flex-none transition-[transform,color]',
                CARET_SCOPE[scope],
              )}
            />
          </div>
        )}
      </DisclosureTrigger>
    </>
  );
}

/** Same footprint and clock as the live burst that will take over this position. */
export function TurnWorkingRow({ sessionId, label, startedAt }: { sessionId: string; label: string; startedAt: number | null }) {
  return (
    <div data-testid="session-working-row" className={SUMMARY_LINE}>
      <SessionDotMatrix sessionId={sessionId} size={14} className="shrink-0" />
      <span role="status" className="min-w-0 truncate">{label}</span>
      {startedAt !== null ? <LiveElapsed startedAt={startedAt} /> : null}
    </div>
  );
}

/** The live line's clock: the turn's time since its start, ticking on its own so only this text
 *  re-renders each second, never the turn around it. */
function LiveElapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const label = formatDuration(Math.max(0, now - startedAt));
  return label ? <span className="shrink-0 tabular-nums">{label}</span> : null;
}
