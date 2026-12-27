'use client';

import {
  agentHoursForCredits,
  CREDIT_TIERS,
  creditsForUsd,
  formatWholeUsd,
  monthlyCreditsForUsd,
  planBonusPercent,
} from '@kortix/ui/internal/billing/compute-pricing';
import { useLocale, useTranslations } from '@/i18n/use-translations';
import { formatCredits } from '@kortix/shared';
import { cn } from '@kortix/ui';
import { Badge } from '@kortix/ui/badge';
import { useRef, type KeyboardEvent, type PointerEvent } from 'react';

import { RollingNumber } from './rolling-number';

const MONTHLY_STEPS: readonly number[] = CREDIT_TIERS.map((tier) => tier.monthlyUsd);

const COMPACT_NUMBER_FORMATS = new Map<string, Intl.NumberFormat>();
function getCompactNumberFormat(locale: string): Intl.NumberFormat {
  let formatter = COMPACT_NUMBER_FORMATS.get(locale);
  if (!formatter) {
    formatter = new Intl.NumberFormat(locale, { notation: 'compact' });
    COMPACT_NUMBER_FORMATS.set(locale, formatter);
  }
  return formatter;
}

/** A step's place on the track, 0% to 100%. */
function position(index: number, last: number): string {
  return `${last === 0 ? 0 : (index / last) * 100}%`;
}

/**
 * The credits tier picker on /pricing and in the upgrade modal: a ladder with
 * one tick per tier and a bar on the chosen one, under the credits (left) and
 * the price (right). Same tiers and copy as `CreditTierSelect`, which billing
 * settings keep.
 *
 * It is one `role="slider"`: drag or click the track, or use the arrow keys,
 * Page Up / Page Down (5 tiers) and Home / End.
 */
export function CreditLadder({
  value,
  onChange,
  disabled = false,
  stackBelowXl = true,
  steps = MONTHLY_STEPS,
  suffix,
  label,
  oneTime = false,
}: {
  value: number;
  onChange: (monthlyUsd: number) => void;
  /** Locks the ladder, for example while checkout starts. */
  disabled?: boolean;
  /** /pricing's three cards are about 240px wide from lg to xl, so the price
   *  block moves under the count there. A wider host (the upgrade modal's two
   *  columns) passes `false` and keeps one row at every width. */
  stackBelowXl?: boolean;
  /** The dollar amounts on the track. Defaults to the monthly tiers; the
   *  out-of-credits modal passes the one-off presets for an account that may
   *  buy them. */
  steps?: readonly number[];
  /** The word after the price. Defaults to "/ month". */
  suffix?: string;
  /** The slider's accessible name. Defaults to "Monthly credits tier". */
  label?: string;
  /** One-off amounts (a top-up): the flat rate, no plan volume bonus. */
  oneTime?: boolean;
}) {
  const t = useTranslations('billing.credits.tiers');
  const locale = useLocale();
  const track = useRef<HTMLDivElement>(null);

  const LAST = steps.length - 1;
  const index = Math.max(0, steps.indexOf(value));
  const usd = steps[index];
  const creditsFor = oneTime ? creditsForUsd : monthlyCreditsForUsd;
  const credits = creditsFor(usd);
  const bonus = oneTime ? 0 : planBonusPercent(usd);
  const select = (next: number) => {
    if (disabled) return;
    const clamped = Math.min(LAST, Math.max(0, next));
    if (clamped === index) return;
    onChange(steps[clamped]);
  };

  const pick = (clientX: number) => {
    const rect = track.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    select(Math.round(((clientX - rect.left) / rect.width) * LAST));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pick(event.clientX);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) pick(event.clientX);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const steps: Record<string, number> = {
      ArrowRight: index + 1,
      ArrowUp: index + 1,
      ArrowLeft: index - 1,
      ArrowDown: index - 1,
      PageUp: index + 5,
      PageDown: index - 5,
      Home: 0,
      End: LAST,
    };
    if (!(event.key in steps)) return;
    event.preventDefault();
    select(steps[event.key]);
  };

  const price = formatWholeUsd(usd, locale);
  const creditsLabel = t('credits', { credits: formatCredits(credits, { locale }) });
  // "20K credits": the catalog's credits label around the short count. The
  // count is set large and the unit muted; a locale that puts the unit first
  // keeps the whole label at one size.
  const compact = getCompactNumberFormat(locale).format(credits);
  const compactLabel = t('credits', { credits: compact });
  const unit = compactLabel.startsWith(compact) ? compactLabel.slice(compact.length) : null;
  // "≈ 2,740 agent hours": the hour figure rolls like the count beside it;
  // the words around it stay put. The short form, so the line fits under
  // the price at every tier ("≈ 456,860 agent hours" at $50,000) without
  // wrapping or cutting off.
  const hours = formatCredits(agentHoursForCredits(credits), { locale });
  const hoursLine = t('hoursShort', { hours });
  const hoursAt = hoursLine.indexOf(hours);

  return (
    <div>
      {/* Paper "Pricing · Credits card" V08: the count is the hero on the
          left; the price and what it buys share one right-aligned column, so
          nothing trails under the ladder. Each line is one line at every
          tier, so the card keeps one height. */}
      {/* From lg to xl the three cards are too narrow (about 240px) for two
          columns, so the price block sits under the count. The switch is
          by breakpoint, never by content, so moving the ladder cannot
          change the layout. */}
      <div
        className={cn(
          'flex items-end justify-between gap-4',
          stackBelowXl && 'lg:max-xl:flex-col lg:max-xl:items-start lg:max-xl:gap-2',
        )}
      >
        <p className="flex shrink-0 items-baseline">
          {/* "credits" sits right after the count. A slot as wide as the
              widest count ("2.5M") left a wide hole after "5K". */}
          <span className="text-3xl tracking-tight tabular-nums">
            <RollingNumber value={unit === null ? compactLabel : compact} className="text-foreground" />
          </span>
          {unit ? <span className="text-muted-foreground ml-1.5 text-sm">{unit.trim()}</span> : null}
        </p>
        <div
          className={cn(
            'flex min-w-0 flex-col items-end gap-0.5',
            stackBelowXl && 'lg:max-xl:items-start',
          )}
        >
          <p className="flex items-baseline gap-1">
            {/* The plan volume bonus, beside the price it is earned on. */}
            {bonus > 0 ? (
              <Badge variant="muted" className="mr-1 self-center tabular-nums">
                {t('bonus', { percent: bonus })}
              </Badge>
            ) : null}
            <RollingNumber value={price} className="text-foreground text-lg" />
            <span className="text-muted-foreground text-sm">{suffix ?? t('perMonth')}</span>
          </p>
          <p className="text-muted-foreground max-w-full truncate text-xs tabular-nums" aria-live="polite">
            {hoursAt === -1 ? (
              hoursLine
            ) : (
              <>
                {hoursLine.slice(0, hoursAt)}
                <RollingNumber value={hours} />
                {hoursLine.slice(hoursAt + hours.length)}
              </>
            )}
          </p>
        </div>
      </div>

      {/* The track: the inset keeps the end ticks off the rounded edge.
          `overflow-x-clip` contains the bar's layer: translated up to a full
          track width right, it otherwise widens the scroll area of a host
          that scrolls (the upgrade modal scrolled sideways at high tiers).
          The 16px inset keeps the end bars and the focus outline's sides
          inside; y stays visible, so the outline's top and bottom show. */}
      <div
        className={cn('bg-background mt-4 overflow-x-clip rounded-lg border px-4', disabled && 'opacity-50')}
      >
        <div
          ref={track}
          role="slider"
          tabIndex={disabled ? -1 : 0}
          aria-disabled={disabled || undefined}
          aria-label={label ?? t('label')}
          aria-valuemin={0}
          aria-valuemax={LAST}
          aria-valuenow={index}
          aria-valuetext={`${creditsLabel}, ${t('price', { amount: price })}`}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onKeyDown={onKeyDown}
          className={cn(
            'outline-ring relative h-12 touch-none rounded-md select-none focus-visible:outline-2 focus-visible:outline-offset-4',
            disabled ? 'cursor-not-allowed' : 'cursor-pointer',
          )}
        >
          {steps.map((item, i) => (
            <span
              key={item}
              aria-hidden
              className="bg-border absolute top-1/2 h-3 w-px -translate-x-1/2 -translate-y-1/2"
              style={{ left: position(i, LAST) }}
            />
          ))}
          {/* The bar rides a full-width layer moved by transform, so the move
              animates on the compositor, not on `left`. */}
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 transition-transform duration-normal ease-out motion-reduce:transition-none"
            style={{ transform: `translateX(${position(index, LAST)})` }}
          >
            {/* Width: one spacing step (0.23rem, about 3.7px) plus 1px, about 4.7px. */}
            <span className="bg-ring absolute top-1/2 left-0 h-8 w-[calc(var(--spacing)+1px)] -translate-x-1/2 -translate-y-1/2 rounded-full" />
          </span>
        </div>
      </div>

    </div>
  );
}
