'use client';

import { AnimatePresence, m } from 'motion/react';
import { useReducedMotion } from '../../internal/hooks/use-reduced-motion';

import { SessionDotMatrix } from '../../primitives/dot-matrix/session-dot-matrix';
import { TextShimmer } from '../../primitives/text-shimmer';
import { cn } from '../../lib/utils';

const DEFAULT_STATUS = 'Thinking';

const ROLL_SWAP = {
  initial: { transform: 'translateY(100%)', opacity: 0 },
  animate: { transform: 'translateY(0%)', opacity: 1 },
  exit: { transform: 'translateY(-100%)', opacity: 0 },
  transition: { type: 'spring', duration: 0.3, bounce: 0 },
} as const;

const FADE_SWAP = {
  initial: { opacity: 0 },
  animate: { opacity: 1 },
  exit: { opacity: 0 },
  transition: { duration: 0.2, ease: 'easeOut' },
} as const;

export function SessionBusyIndicator({
  statusText,
  elapsedLabel,
  retryLabel,
  sessionId,
  glyph,
  className,
}: {
  statusText?: string;
  /**
   * Live elapsed time for the current status, e.g. `"24s"`. Rendered beside the
   * phrase in its OWN non-animated span: it ticks once a second, and folding it
   * into `statusText` would change the `AnimatePresence` key every second and
   * replay the roll-swap forever during long tool calls.
   */
  elapsedLabel?: string;
  retryLabel?: string;
  /**
   * Keys the dot-matrix glyph: each session hashes to its own variant
   * (`SessionDotMatrix`), stable for that session's whole life. Session-less
   * surfaces (home demo, debug harness) omit it and keep the default glyph.
   */
  sessionId?: string;
  /** Replaces the session's dot-matrix glyph (one host-chosen mark, same 14px slot). */
  glyph?: React.ReactNode;
  className?: string;
}): React.ReactElement {
  const reduceMotion = useReducedMotion() ?? false;
  const retryText = retryLabel?.trim();
  const isRetrying = Boolean(retryText);
  const status = statusText?.trim();
  const elapsed = elapsedLabel?.trim();

  const label = retryText || status || DEFAULT_STATUS;
  const swap = reduceMotion ? FADE_SWAP : ROLL_SWAP;

  return (
    <m.div
      role="status"
      aria-live="polite"
      data-testid="session-busy-indicator"
      className={cn(
        'text-muted-foreground flex w-full min-w-0 items-center gap-1.5 py-0.5 text-xs',
        className,
      )}
    >
      {glyph ?? <SessionDotMatrix sessionId={sessionId} size={14} className="shrink-0" />}
      <span className="relative min-w-0 flex-1" aria-hidden>
        {isRetrying ? (
          <span className="text-muted-foreground block truncate text-sm leading-5 tabular-nums">
            {label}
          </span>
        ) : (
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="relative block min-w-0 flex-1 overflow-hidden leading-5">
              <AnimatePresence initial={false} mode="popLayout">
                <m.span
                  key={label}
                  initial={swap.initial}
                  animate={swap.animate}
                  exit={swap.exit}
                  transition={swap.transition}
                  className="block min-w-0 whitespace-nowrap"
                >
                  <TextShimmer className="truncate text-center align-middle text-sm leading-5">
                    {label}
                  </TextShimmer>
                </m.span>
              </AnimatePresence>
            </span>
            {elapsed ? (
              <span className="text-muted-foreground shrink-0 text-sm leading-5 tabular-nums">
                {elapsed}
              </span>
            ) : null}
          </span>
        )}
      </span>
      <span className="sr-only">{label}</span>
    </m.div>
  );
}
