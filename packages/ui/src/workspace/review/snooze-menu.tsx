'use client';

import { type ApiReviewItem, snoozeReviewItem, unsnoozeReviewItem } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { ArrowUUpLeftIcon, CalendarBlankIcon, CaretDownIcon, ClockIcon, InfinityIcon, SunHorizonIcon } from '@phosphor-icons/react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { invalidateReviewInbox } from '../../files/project/hooks/use-review-items';
import { useLocale, useTranslations } from '../../i18n';
import { Button } from '../../primitives/button';
import { Calendar } from '../../primitives/calendar';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '../../primitives/dropdown-menu';
import { Input } from '../../primitives/input';
import { errorToast, successToast } from '../../primitives/toast';

const MORNING = 9;

function morning(now: Date, days: number): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, MORNING);
}

/** The offered times. Next Monday is left out on a Sunday: it is tomorrow. */
export function snoozePresets(now: Date): { id: 'hour' | 'tomorrow' | 'monday'; at: Date }[] {
  const toMonday = (8 - now.getDay()) % 7 || 7;
  return [
    { id: 'hour', at: new Date(now.getTime() + 60 * 60 * 1000) },
    { id: 'tomorrow', at: morning(now, 1) },
    ...(toMonday > 1 ? [{ id: 'monday' as const, at: morning(now, toMonday) }] : []),
  ];
}

/** "Sat, Dec 26, 9:00 AM" in the reader's language. */
export function snoozeTime(until: string | Date, locale: string): string {
  return new Date(until).toLocaleString(locale, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** "Snoozed until …", or "Snoozed" when it has no end. */
export function useSnoozeLabel() {
  const t = useTranslations('hardcodedUi.reviewWork.snooze');
  const locale = useLocale();
  return (until: string | null) => (until ? t('until', { time: snoozeTime(until, locale) }) : t('snoozed'));
}

export function useSnooze(projectId: string, itemId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (until: string | null | undefined) =>
      until === undefined ? unsnoozeReviewItem(projectId, itemId) : snoozeReviewItem(projectId, itemId, until),
    onSuccess: (row: ApiReviewItem) => qc.setQueryData([...qk.project.reviewItemsScope(projectId), 'item', itemId], row),
    onSettled: () => invalidateReviewInbox(qc, projectId),
    onError: (error) => errorToast(error.message),
  });
}

type SnoozeProps = {
  projectId: string;
  itemId: string;
  snooze: { until: string | null } | null | undefined;
  disabled?: boolean;
  onSnoozed?: () => void;
};

/** Put an output off for later, for this person only, or bring it back. */
export function SnoozeMenu({ projectId, itemId, snooze, disabled, onSnoozed }: SnoozeProps) {
  const t = useTranslations('hardcodedUi.reviewWork.snooze');
  const label = useSnoozeLabel();
  const change = useSnooze(projectId, itemId);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" className="text-muted-foreground hover:text-foreground" disabled={disabled || change.isPending}>
          <ClockIcon />
          {t(snooze ? 'snoozed' : 'snooze')}
          <CaretDownIcon />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-64">
        <DropdownMenuLabel>{snooze ? label(snooze.until) : t('title')}</DropdownMenuLabel>
        <SnoozeRows snooze={snooze} onSnoozed={onSnoozed} change={change} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Snooze as one row of another menu, with its times beside it. The host holds
 * `change` (`useSnooze`): this row is gone before the server answers.
 */
export function SnoozeSubmenu(props: RowsProps) {
  const t = useTranslations('hardcodedUi.reviewWork.snooze');
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <ClockIcon />
        {t(props.snooze ? 'snoozed' : 'snooze')}
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent className="min-w-64">
        <SnoozeRows {...props} />
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

type RowsProps = Pick<SnoozeProps, 'snooze' | 'onSnoozed'> & { change: ReturnType<typeof useSnooze> };

function SnoozeRows({ snooze, onSnoozed, change }: RowsProps) {
  const t = useTranslations('hardcodedUi.reviewWork.snooze');
  const locale = useLocale();
  const label = useSnoozeLabel();
  // The rows mount when the menu opens, so the offered times are from now.
  const [now] = useState(() => new Date());
  const hold = (at: Date | null) => {
    const until = at?.toISOString() ?? null;
    change.mutate(until, {
      onSuccess: () => {
        successToast(label(until), { actions: [{ label: t('undo'), onClick: () => change.mutate(undefined) }] });
        onSnoozed?.();
      },
    });
  };
  const time = (at: Date, day: boolean) =>
    at.toLocaleString(locale, { ...(day ? { weekday: 'short' as const } : {}), hour: 'numeric', minute: '2-digit' });
  return (
    <>
      {snooze ? (
        <>
          <DropdownMenuItem onSelect={() => change.mutate(undefined)}>
            <ArrowUUpLeftIcon />
            {t('back')}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      ) : null}
      {snoozePresets(now).map(({ id, at }) => (
        <DropdownMenuItem key={id} onSelect={() => hold(at)}>
          {id === 'hour' ? <ClockIcon /> : id === 'tomorrow' ? <SunHorizonIcon /> : <CalendarBlankIcon />}
          {t(id)}
          <span className="text-muted-foreground ms-auto ps-6 text-xs tabular-nums">{time(at, id !== 'hour')}</span>
        </DropdownMenuItem>
      ))}
      <DropdownMenuSub>
        <DropdownMenuSubTrigger>
          <CalendarBlankIcon />
          {t('choose')}
        </DropdownMenuSubTrigger>
        <DropdownMenuSubContent>
          <ChooseTime now={now} onChoose={hold} />
        </DropdownMenuSubContent>
      </DropdownMenuSub>
      <DropdownMenuItem onSelect={() => hold(null)}>
        <InfinityIcon />
        {t('indefinitely')}
      </DropdownMenuItem>
    </>
  );
}

function ChooseTime({ now, onChoose }: { now: Date; onChoose: (at: Date) => void }) {
  const t = useTranslations('hardcodedUi.reviewWork.snooze');
  const [day, setDay] = useState(() => morning(now, 1));
  const [clock, setClock] = useState('09:00');
  const [hours, minutes] = clock.split(':').map(Number);
  const at = new Date(day.getFullYear(), day.getMonth(), day.getDate(), hours, minutes);
  const last = new Date(now.getFullYear() + 1, now.getMonth(), now.getDate());
  return (
    <>
      {/* The menu reads letters and arrows as its own: here they belong to the calendar and the field. */}
      <div onKeyDown={(event) => { if (event.key !== 'Escape' && event.key !== 'Tab') event.stopPropagation(); }}>
        <Calendar
          mode="single"
          fixedWeeks={false}
          selected={day}
          defaultMonth={day}
          disabled={[{ before: now }, { after: last }]}
          onSelect={(picked) => picked && setDay(picked)}
          className="px-2 pt-2 pb-1"
        />
        <label className="flex items-center justify-between gap-4 px-2 py-1 text-sm">
          <span className="text-muted-foreground">{t('time')}</span>
          <Input type="time" value={clock} onChange={(event) => setClock(event.target.value)} className="w-32 tabular-nums" />
        </label>
      </div>
      <DropdownMenuSeparator />
      <DropdownMenuItem disabled={!(at.getTime() > now.getTime())} onSelect={() => onChoose(at)}>
        <ClockIcon />
        {t('snooze')}
      </DropdownMenuItem>
    </>
  );
}
