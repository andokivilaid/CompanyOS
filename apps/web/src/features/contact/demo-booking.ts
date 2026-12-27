import { companyEmailError } from '@/lib/personal-email';

/** One public sales event, used by the embed and its direct fallback. */
export const SALES_BOOKING_URL = 'https://cal.com/team/kortix/intro';
export const SALES_BOOKING_LINK = new URL(SALES_BOOKING_URL).pathname.slice(1);

/** Why this address cannot book, as a `workingSessionCopy` key. Every booking form asks here. */
export function bookingEmailError(email: string): 'errorEmail' | 'errorWorkEmail' | null {
  const problem = companyEmailError(email);
  return problem === 'invalid' ? 'errorEmail' : problem === 'personal' ? 'errorWorkEmail' : null;
}

/** The fields of Cal.com's `bookingSuccessfulV2` embed event that we read. */
export interface CalBooking {
  uid?: string;
  title?: string;
  startTime?: string;
  endTime?: string;
}

type BookingListener = (e: CustomEvent<{ data: CalBooking }>) => void;

/** The `on` / `off` slice of the Cal.com embed API (`getCalApi`). */
export type CalEventApi = (
  method: 'on' | 'off',
  args: { action: 'bookingSuccessfulV2'; callback: BookingListener },
) => void;

/**
 * Listen for a completed booking and return the cleanup. The embed API keeps
 * listeners per namespace for the life of the page, so a listener that is
 * never removed fires again on every later booking, once per modal open.
 */
export function subscribeBookingSuccess(
  cal: CalEventApi,
  onBooked: (booking: CalBooking) => void,
): () => void {
  const callback: BookingListener = (e) => onBooked(e.detail.data);
  cal('on', { action: 'bookingSuccessfulV2', callback });
  return () => cal('off', { action: 'bookingSuccessfulV2', callback });
}

/** The embed reports when the inline calendar is usable or cannot open. */
export type CalLoadEventApi = (
  method: 'on' | 'off',
  args: { action: 'linkReady' | 'linkFailed'; callback: () => void },
) => void;

export function subscribeCalendarLoad(
  cal: CalLoadEventApi,
  onChange: (state: 'ready' | 'unavailable') => void,
): () => void {
  const ready = () => onChange('ready');
  const failed = () => onChange('unavailable');
  cal('on', { action: 'linkReady', callback: ready });
  cal('on', { action: 'linkFailed', callback: failed });
  return () => {
    cal('off', { action: 'linkReady', callback: ready });
    cal('off', { action: 'linkFailed', callback: failed });
  };
}

interface BookedSlot {
  month: string;
  day: string;
  weekday: string;
  time: string;
  zone: string;
  minutes: number;
}

/** The booked slot, in the viewer's locale and time zone. */
export function formatBookedSlot(
  booking: CalBooking,
  locale?: string,
  timeZone?: string,
): BookedSlot | null {
  const start = new Date(booking.startTime ?? '');
  const end = new Date(booking.endTime ?? '');
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) return null;

  const part = (options: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(locale, { timeZone, ...options });
  const zone = part({ timeZoneName: 'short' })
    .formatToParts(start)
    .find((p) => p.type === 'timeZoneName')?.value;

  return {
    month: part({ month: 'short' }).format(start),
    day: part({ day: '2-digit' }).format(start),
    weekday: part({ weekday: 'short' }).format(start),
    time: part({ hour: 'numeric', minute: '2-digit' }).formatRange(start, end),
    zone: zone ?? '',
    minutes: Math.round((end.getTime() - start.getTime()) / 60_000),
  };
}
