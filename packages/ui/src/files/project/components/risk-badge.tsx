'use client';

/**
 * A change's risk, drawn the same way on every surface that shows a change:
 * the Review row and pane, the change dialog, the session's result card and
 * Files › Proposed changes.
 *
 * - `RiskSignal`: one small glyph, read like a priority. Three ascending bars
 *   with one filled for low and two for medium, a rounded red square with
 *   "!" for high, three dashes when the change is not rated. Only high
 *   carries colour; the bars are ink.
 * - `RiskBadge`: the glyph and "Low risk" as a quiet property (no pill), plus
 *   at most one reason after it. For a row or a header.
 * - `RiskSummary`: what to do about the level, and every reason, as an Alert
 *   in the level's tone (information, warning, stop) led by the glyph. For
 *   the Review pane, under its property row.
 */

import type { ReviewItemRisk as ReviewRisk } from '@kortix/sdk';

import { useTranslations } from '../../../i18n';
import { cn } from '../../../internal/lib/utils';
import { Alert, AlertMedia, AlertTitle } from '../../../primitives/alert';

/**
 * One property of a change (status, risk, author, time): an icon and a word,
 * muted, with no border. Every property in the Review pane's row uses it.
 */
export const PROPERTY = 'text-muted-foreground inline-flex min-w-0 items-center gap-1.5 text-xs';

/** The bars' x positions and heights, left to right, on a 16 px grid. */
const BARS = [
  { x: 1.5, y: 9, h: 5.5 },
  { x: 6.5, y: 5.75, h: 8.75 },
  { x: 11.5, y: 2.5, h: 12 },
] as const;

/** How many bars each level fills. */
const FILLED: Record<'low' | 'medium', number> = { low: 1, medium: 2 };

/** The level's glyph as one 16 × 16 SVG, coloured by `className`. The risk filter's trigger draws it too. */
export function RiskGlyph({ level, className }: { level: ReviewRisk; className?: string }) {
  if (level === 'high') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden className={className}>
        {/* The "!" is cut out of the square, so it reads on any tone and theme. */}
        <path
          fill="currentColor"
          fillRule="evenodd"
          d="M4.5 1h7A3.5 3.5 0 0 1 15 4.5v7a3.5 3.5 0 0 1-3.5 3.5h-7A3.5 3.5 0 0 1 1 11.5v-7A3.5 3.5 0 0 1 4.5 1Zm3.5 2.75a.9.9 0 0 0-.9.9v3.7a.9.9 0 0 0 1.8 0v-3.7a.9.9 0 0 0-.9-.9Zm0 6.8a1.05 1.05 0 1 0 0 2.1 1.05 1.05 0 0 0 0-2.1Z"
        />
      </svg>
    );
  }
  if (level === 'none') {
    return (
      <svg viewBox="0 0 16 16" aria-hidden className={className}>
        {BARS.map((bar) => (
          <rect key={bar.x} x={bar.x} y="7.25" width="3" height="1.5" rx="0.75" fill="currentColor" />
        ))}
      </svg>
    );
  }
  const filled = FILLED[level];
  return (
    <svg viewBox="0 0 16 16" aria-hidden className={className}>
      {BARS.map((bar, i) => (
        <rect
          key={bar.x}
          data-filled={i < filled || undefined}
          x={bar.x}
          y={bar.y}
          width="3"
          height={bar.h}
          rx="1"
          fill="currentColor"
          fillOpacity={i < filled ? 1 : 0.3}
        />
      ))}
    </svg>
  );
}

/**
 * The risk as one glyph. `pending`: the change still waits on someone, so
 * the glyph is ink (red for high); a settled change draws it muted.
 * `small`: 14 px for a property or a menu row; else 16 px centred in the
 * list row's 32 px leading slot.
 */
export function RiskSignal({
  risk,
  pending,
  small = false,
  className,
}: {
  risk: ReviewRisk;
  pending: boolean;
  small?: boolean;
  /** Overrides the 32 px slot (a one-line review row uses a 24 px tall one). */
  className?: string;
}) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  const level: ReviewRisk =
    risk === 'none' || risk === 'low' || risk === 'medium' || risk === 'high' ? risk : 'medium';
  const tone =
    level === 'none' || !pending
      ? 'text-muted-foreground'
      : level === 'high'
        ? 'text-kortix-red'
        : 'text-foreground';
  return (
    <span
      role="img"
      data-risk-glyph={level}
      aria-label={level === 'none' ? tRisk('notRated') : tRisk(`level.${level}`)}
      className={cn('flex shrink-0 items-center justify-center', small ? 'size-3.5' : 'size-8', className)}
    >
      <RiskGlyph level={level} className={cn(small ? 'size-3.5' : 'size-4', tone)} />
    </span>
  );
}

/** Low, medium or high: the levels a change can be rated. */
type ChangeRisk = Exclude<ReviewRisk, 'none'>;

const isChangeRisk = (risk: ReviewRisk | null | undefined): risk is ChangeRisk =>
  risk === 'low' || risk === 'medium' || risk === 'high';

/**
 * The glyph and "Medium risk" as a quiet property, with one reason after a dot when
 * given. Nothing for an unrated change (`risk` null) or a `none` rating.
 */
export function RiskBadge({
  risk,
  reason,
  pending = true,
  className,
}: {
  risk: ReviewRisk | null | undefined;
  reason?: string | null;
  pending?: boolean;
  className?: string;
}) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  if (!isChangeRisk(risk)) return null;
  return (
    <span
      data-testid="risk-badge"
      data-risk={risk}
      className={cn('text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs', className)}
    >
      <span data-slot="risk-level" className="inline-flex shrink-0 items-center gap-1.5">
        <RiskSignal risk={risk} pending={pending} small />
        {tRisk(`level.${risk}`)}
      </span>
      {reason ? (
        <>
          <span aria-hidden>•</span>
          <span className="truncate">{reason}</span>
        </>
      ) : null}
    </span>
  );
}

/**
 * The Review pane's risk property when the change is not rated: three dashes
 * and "Checking risk…" while it waits, "Not rated yet" once settled.
 */
export function RiskPendingBadge({ pending }: { pending: boolean }) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  return (
    <span data-testid="risk-badge" data-risk="none" className={PROPERTY}>
      <RiskSignal risk="none" pending={false} small />
      {pending ? tRisk('checking') : tRisk('notRated')}
    </span>
  );
}

/**
 * The Review pane's risk block, under the property row that names the level:
 * what to do about it, then the reasons. A low-risk change shows only the
 * guidance; `blockers` (why it cannot merge now) show at every level.
 * Nothing for an unrated change: its property says so.
 */
export function RiskSummary({
  risk,
  reasons,
  blockers = [],
  pending = true,
}: {
  risk: ReviewRisk | null | undefined;
  reasons: string[];
  blockers?: string[];
  pending?: boolean;
}) {
  const tRisk = useTranslations('hardcodedUi.reviewRisk');
  if (!isChangeRisk(risk)) {
    return blockers.length > 0 ? (
      <Alert variant="warning" data-testid="risk-summary">
        <ReasonList reasons={blockers} />
      </Alert>
    ) : null;
  }
  const lines = [...blockers, ...(risk === 'low' ? [] : reasons)];
  return (
    <Alert
      variant={RISK_ALERT[risk]}
      data-testid="risk-summary"
      data-risk={risk}
      data-pending={pending || undefined}
    >
      <AlertMedia>
        <RiskGlyph level={risk} className={risk === 'high' ? 'text-kortix-red' : 'text-foreground'} />
      </AlertMedia>
      <AlertTitle className="font-medium text-pretty">{tRisk(`guidance.${risk}`)}</AlertTitle>
      {lines.length > 0 ? <ReasonList reasons={lines} /> : null}
    </Alert>
  );
}

/** The Alert tone of each level: neutral information, a warning, a stop. */
const RISK_ALERT: Record<ChangeRisk, 'default' | 'warning' | 'destructive'> = {
  low: 'default',
  medium: 'warning',
  high: 'destructive',
};

function ReasonList({ reasons }: { reasons: string[] }) {
  return (
    <ul className="text-foreground mt-1 list-disc space-y-0.5 pl-5 text-sm">
      {reasons.map((reason) => (
        <li key={reason} className="text-pretty">
          {reason}
        </li>
      ))}
    </ul>
  );
}
