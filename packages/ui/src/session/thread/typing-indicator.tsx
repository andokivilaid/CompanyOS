'use client';

import { useEffect, useState } from 'react';
import { type OrbState, ThinkingOrb } from 'thinking-orbs';

import { useTranslations } from '../../i18n';
import { cn } from '../../lib/utils';
import { useReduceMotionActive } from '../../internal/hooks/use-reduced-motion';

/** The clock of a wait since `sinceIso` ("0:42"), ticking each second; null without a start. */
export function useElapsedLabel(sinceIso: string | null | undefined, format: (ms: number) => string): string | null {
  const since = sinceIso ? Date.parse(sinceIso) : NaN;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (Number.isNaN(since)) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  return Number.isNaN(since) ? null : format(Math.max(0, now - since));
}

/** What the orb draws: a scan, a line being written, a link being made, a puzzle, or plain work. */
export type { OrbState };

/**
 * The agent's busy line in a messages-only thread (`TranscriptRows.messagesOnly`):
 * a small orb of moving dots, and beside it the words of the wait when there
 * are any. Its shape follows the work (`state`): it scans, writes, connects.
 * "Kortix is typing…" is only its accessible label. It takes the theme from
 * the page, and "Reduce motion" (the switch, or the system's) holds it still.
 */
export function TypingIndicator({
  name,
  state = 'solving',
  className,
  detail,
  detailDelayMs = 0,
  still = false,
}: {
  name: string;
  state?: OrbState;
  className?: string;
  /**
   * A quiet status after the orb ("Starting…", "Working · 0:42"): what the
   * wait is, so a long one never reads as frozen. Shown after `detailDelayMs`
   * (a short wait stays the orb alone).
   */
  detail?: string | null;
  detailDelayMs?: number;
  /** Nothing works yet: the orb holds still, and its label says that it starts. */
  still?: boolean;
}) {
  const t = useTranslations('sessionUi.turn');
  const reduceMotion = useReduceMotionActive();
  const label = still ? t('starting') : t('typing', { name });
  const [late, setLate] = useState(detailDelayMs <= 0);
  useEffect(() => {
    if (detailDelayMs <= 0) return;
    const timer = setTimeout(() => setLate(true), detailDelayMs);
    return () => clearTimeout(timer);
  }, [detailDelayMs]);
  // `late` belongs to the delay it was set for: a start that becomes work shows its words at once.
  const shownDetail = detail && (late || detailDelayMs <= 0) ? detail : null;
  return (
    // The orb stands under the name the row already shows: the label is for screen readers only.
    <div
      role="status"
      aria-live="polite"
      aria-label={label}
      data-testid="typing-indicator"
      className={cn('flex h-6 items-center', className)}
    >
      <ThinkingOrb aria-hidden state={state} size={20} paused={reduceMotion || still} className="shrink-0" />
      {shownDetail ? (
        // Plain text, no motion: it changes once a second while the clock runs.
        <span className="text-muted-foreground ml-2 text-xs tabular-nums">{shownDetail}</span>
      ) : null}
    </div>
  );
}
