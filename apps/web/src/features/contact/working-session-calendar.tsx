'use client';

import Cal, { getCalApi } from '@calcom/embed-react';
import { Skeleton } from '@kortix/ui/skeleton';
import { useTheme } from 'next-themes';
import { useEffect, useRef, useState } from 'react';

import { MarketingButton } from '@/features/marketing/kit/marketing-button';
import { track } from '@/lib/track';

import {
  SALES_BOOKING_LINK,
  SALES_BOOKING_URL,
  subscribeBookingSuccess,
  subscribeCalendarLoad,
} from './demo-booking';
import { WorkEmailForm } from './work-email-form';
import { useWorkingSessionCopy } from './working-session-copy';

const NAMESPACE = 'working-session-page';
const IFRAME_ID = 'working-session-cal';

/**
 * Cal.com's variables, fed from this page's tokens, so the booker reads as part
 * of the page: no second frame, our ink for the selected day, our hairlines.
 */
function bookerColors() {
  const token = (name: string) =>
    getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return {
    'cal-bg': token('--background'),
    'cal-bg-muted': token('--background'),
    'cal-bg-emphasis': token('--secondary'),
    'cal-border': token('--border'),
    'cal-border-subtle': token('--border'),
    'cal-border-booker': 'transparent',
    'cal-brand': token('--primary'),
    'cal-brand-text': token('--primary-foreground'),
    'cal-text': token('--foreground'),
    'cal-text-emphasis': token('--foreground'),
    'cal-text-subtle': token('--muted-foreground'),
  };
}

/** The details, the month and the times, in the shape the booker loads into. */
function CalendarSkeleton() {
  return (
    <div
      aria-hidden
      className="absolute inset-0 grid gap-8 p-6 md:grid-cols-[13rem_minmax(0,1fr)_13rem]"
    >
      <div className="hidden flex-col gap-3 md:flex">
        <Skeleton className="size-10 rounded-full py-0 motion-reduce:animate-none" />
        <Skeleton className="h-5 w-3/4 py-0 motion-reduce:animate-none" />
        <Skeleton className="h-16 py-0 motion-reduce:animate-none" />
      </div>
      <div className="grid grid-cols-7 content-start gap-1">
        {Array.from({ length: 35 }, (_, i) => (
          <Skeleton key={i} className="aspect-square py-0 motion-reduce:animate-none" />
        ))}
      </div>
      <div className="hidden flex-col gap-2 md:flex">
        {Array.from({ length: 9 }, (_, i) => (
          <Skeleton key={i} className="h-10 py-0 motion-reduce:animate-none" />
        ))}
      </div>
    </div>
  );
}

interface CalendarCopy {
  title: string;
  loading: string;
  unavailable: string;
  openCalendar: string;
}

/** Work email first, then the calendar with that address filled in. */
export function WorkingSessionBooking(copy: CalendarCopy) {
  const t = useWorkingSessionCopy();
  const [email, setEmail] = useState('');
  if (email) return <WorkingSessionCalendar {...copy} email={email} />;
  return (
    // The calendar's own height, so nothing below moves when it replaces the form.
    <div className="flex min-h-96 flex-col justify-center px-4 sm:items-center md:min-h-[31rem]">
      <div className="flex flex-col gap-5">
        <h2 className="text-foreground text-xl font-medium">{copy.title}</h2>
        <WorkEmailForm submitLabel={t('continue')} onSubmit={setEmail} />
      </div>
    </div>
  );
}

function WorkingSessionCalendar({
  title,
  loading,
  unavailable,
  openCalendar,
  email,
}: CalendarCopy & { email: string }) {
  const region = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const { resolvedTheme } = useTheme();
  const theme = resolvedTheme === 'dark' ? 'dark' : 'light';

  // The email form that held focus is gone. Keep the keyboard at the booking.
  useEffect(() => region.current?.focus(), []);

  useEffect(() => {
    let cancelled = false;
    let unsubscribe: (() => void) | undefined;
    const timer = window.setTimeout(() => setState('unavailable'), 15_000);
    void getCalApi({ namespace: NAMESPACE })
      .then((cal) => {
        if (cancelled) return;
        const stopLoad = subscribeCalendarLoad(cal, (next) => {
          window.clearTimeout(timer);
          if (next === 'ready') document.getElementById(IFRAME_ID)?.setAttribute('title', title);
          setState(next);
        });
        const stopBooking = subscribeBookingSuccess(cal, () => {
          track('demo_booked', { source: 'working-session', location: window.location.pathname });
        });
        unsubscribe = () => {
          stopLoad();
          stopBooking();
        };
      })
      .catch(() => {
        if (cancelled) return;
        window.clearTimeout(timer);
        setState('unavailable');
      });
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      unsubscribe?.();
    };
  }, [title]);

  // The theme switch is on this page, so the booker follows it, not the OS.
  useEffect(() => {
    let cancelled = false;
    void getCalApi({ namespace: NAMESPACE })
      .then((cal) => {
        if (cancelled) return;
        const colors = bookerColors();
        cal('ui', {
          theme,
          // The details hold the time zone and, on the last step, the picked time.
          hideEventTypeDetails: false,
          cssVarsPerTheme: { light: colors, dark: colors },
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [theme]);

  return (
    // Reserve the booker's height while the embed loads, so nothing below it moves.
    <div
      ref={region}
      role="group"
      aria-label={title}
      tabIndex={-1}
      className="relative min-h-96 min-w-0 outline-none md:min-h-[31rem]"
    >
      {state === 'loading' && <CalendarSkeleton />}
      <div role="status">
        {state === 'loading' && <p className="sr-only">{loading}</p>}
        {state === 'unavailable' && (
          <div className="flex flex-col items-start gap-4 px-4 py-6 lg:px-11">
            <p className="text-muted-foreground text-base text-pretty">{unavailable}</p>
            <MarketingButton size="md" className="hit-area-y-1" asChild>
              <a href={SALES_BOOKING_URL} target="_blank" rel="noreferrer">
                {openCalendar}
              </a>
            </MarketingButton>
          </div>
        )}
      </div>
      <Cal
        namespace={NAMESPACE}
        calLink={SALES_BOOKING_LINK}
        className="relative w-full"
        config={{ layout: 'month_view', theme, email, iframeAttrs: { id: IFRAME_ID } }}
      />
    </div>
  );
}
