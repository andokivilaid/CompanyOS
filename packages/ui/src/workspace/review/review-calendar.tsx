'use client';

import { useId, useState } from 'react';
import type { DateRange } from 'react-day-picker';

import { useLocale, useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Calendar } from '../../primitives/calendar';
import { nextRangeDraft } from '../../primitives/date-range-picker';
import { Input } from '../../primitives/input';
import { ALL_DATES, reviewDay, type ReviewDates } from './review-order';

const dayOf = (bound: string) => bound.slice(0, 10);
const timeOf = (bound: string) => bound.slice(11);
const parse = (bound: string) => (bound ? new Date(`${dayOf(bound)}T00:00:00`) : undefined);

/** A date range for a filter menu: two clicks pick the days, and each end takes a time of day. */
export function ReviewCalendar({ dates, setDates }: { dates: ReviewDates; setDates: (dates: ReviewDates) => void }) {
  const t = useTranslations('hardcodedUi.reviewPage.filter');
  const common = useTranslations('common');
  const locale = useLocale();
  const id = useId();
  const [draft, setDraft] = useState<DateRange>();
  const selected = draft ?? { from: parse(dates.from), to: parse(dates.to) };
  const dayLabel = new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric', year: 'numeric' });
  const backwards = !!dates.from && dayOf(dates.from) === dayOf(dates.to) && (timeOf(dates.from) || '00:00') > (timeOf(dates.to) || '23:59');
  return (
    <div
      onKeyDown={(event) => {
        // The menu's own typeahead and arrows stay out of the calendar and the fields.
        if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation();
      }}
    >
      <Calendar
        mode="range"
        className="mx-auto w-fit"
        initialFocus
        defaultMonth={selected.to ?? selected.from}
        disabled={{ after: new Date() }}
        selected={selected}
        onSelect={(_, day) => {
          const step = nextRangeDraft(draft, day);
          if (step.kind === 'pending') return setDraft(step.draft);
          setDraft(undefined);
          // New days, same times.
          setDates({ from: reviewDay(step.from) + dates.from.slice(10), to: reviewDay(step.to) + dates.to.slice(10) });
        }}
      />
      {selected.from ? (
        <div className="space-y-2 border-t p-3 text-xs">
          {(['from', 'to'] as const).map((end) => (
            <div key={end} className="flex items-center gap-2">
              <label htmlFor={`${id}-${end}`} className="text-muted-foreground w-12 shrink-0">
                {t(end)}
              </label>
              <span aria-live="polite" className="min-w-0 flex-1 truncate tabular-nums">
                {selected[end] ? dayLabel.format(selected[end]) : null}
              </span>
              <Input
                id={`${id}-${end}`}
                type="time"
                className="w-26 shrink-0 tabular-nums [&::-webkit-calendar-picker-indicator]:hidden"
                disabled={!!draft || !dates[end]}
                aria-invalid={backwards || undefined}
                value={timeOf(dates[end]) || (end === 'from' ? '00:00' : '23:59')}
                onChange={(event) => setDates({ ...dates, [end]: dayOf(dates[end]) + (event.target.value ? `T${event.target.value}` : '') })}
              />
            </div>
          ))}
          <div className="flex justify-end">
            <Button
              variant="ghost"
              onClick={() => {
                setDraft(undefined);
                setDates(ALL_DATES);
              }}
            >
              {common('clear')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
