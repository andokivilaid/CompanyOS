import { describe, expect, test } from 'bun:test';

import {
  bookingEmailError,
  formatBookedSlot,
  SALES_BOOKING_LINK,
  SALES_BOOKING_URL,
  subscribeBookingSuccess,
  subscribeCalendarLoad,
  type CalEventApi,
  type CalLoadEventApi,
} from './demo-booking';

test('the calendar embed and direct fallback use the same team intro event', () => {
  expect(SALES_BOOKING_URL).toBe('https://cal.com/team/kortix/intro');
  expect(new URL(SALES_BOOKING_LINK, 'https://cal.com/').href).toBe(SALES_BOOKING_URL);
});

test('calendar load events report ready or unavailable and are removed on close', () => {
  const listeners = new Map<string, () => void>();
  const cal: CalLoadEventApi = (method, { action, callback }) => {
    if (method === 'on') listeners.set(action, callback);
    else if (listeners.get(action) === callback) listeners.delete(action);
  };
  const changes: string[] = [];
  const unsubscribe = subscribeCalendarLoad(cal, (state) => changes.push(state));
  listeners.get('linkFailed')?.();
  listeners.get('linkReady')?.();
  expect(changes).toEqual(['unavailable', 'ready']);
  unsubscribe();
  expect(listeners.size).toBe(0);
});

describe('bookingEmailError', () => {
  test('accepts company domains and their subdomains, in any case and with spaces around', () => {
    for (const email of [
      'test@acme-example.com',
      'test@mail.acme-example.com',
      '  Test@ACME-Example.COM  ',
      'test+calls@acme-example.co.uk',
    ]) {
      expect(bookingEmailError(email), email).toBeNull();
    }
  });

  test('refuses global, regional, disposable and alias domains', () => {
    for (const domain of [
      'gmail.com',
      'googlemail.com',
      'yahoo.com',
      'outlook.com',
      'hotmail.com',
      'icloud.com',
      'yahoo.es',
      'yahoo.co.jp',
      'outlook.fr',
      'hotmail.it',
      'qq.com',
      'seznam.cz',
      'hey.com',
      'mailinator.com',
      '10minutemail.com',
      'mozmail.com',
      'privaterelay.appleid.com',
      'simplelogin.com',
      'sub.mailinator.com',
    ]) {
      expect(bookingEmailError(`test@${domain}`), domain).toBe('errorWorkEmail');
    }
    expect(bookingEmailError('  Test@GMAIL.com ')).toBe('errorWorkEmail');
  });

  test('accepts custom company domains even when their name resembles a provider', () => {
    for (const domain of ['my-gmail-consulting.com', 'gmail-corp.com', 'mailinator-corp.com']) {
      expect(bookingEmailError(`test@${domain}`), domain).toBeNull();
    }
  });

  test('refuses malformed addresses as malformed, not as personal', () => {
    for (const email of [
      '',
      'test',
      'test.acme-example.com',
      '@acme-example.com',
      'test@',
      'test@acme-example',
      'test@.com',
      'test@gmail.com.',
      'test@acme..com',
      'test@-acme.com',
      'test@acme_example.com',
      'a b@acme-example.com',
      'test@one@acme-example.com',
    ]) {
      expect(bookingEmailError(email), email).toBe('errorEmail');
    }
  });
});

function fakeCal() {
  const listeners = new Set<(e: unknown) => void>();
  const calls: string[] = [];
  const cal: CalEventApi = (method, { action, callback }) => {
    calls.push(`${method}:${action}`);
    if (method === 'on') listeners.add(callback as (e: unknown) => void);
    else listeners.delete(callback as (e: unknown) => void);
  };
  const fire = (data: Record<string, unknown>) =>
    listeners.forEach((l) => l(new CustomEvent('x', { detail: { data } })));
  return { cal, calls, listeners, fire };
}

describe('subscribeBookingSuccess', () => {
  test('the cleanup removes the exact listener it added', () => {
    const { cal, calls, listeners } = fakeCal();
    const unsubscribe = subscribeBookingSuccess(cal, () => {});
    expect(listeners.size).toBe(1);
    unsubscribe();
    expect(listeners.size).toBe(0);
    expect(calls).toEqual(['on:bookingSuccessfulV2', 'off:bookingSuccessfulV2']);
  });

  test('re-opening the modal never stacks a second listener', () => {
    const { cal, listeners, fire } = fakeCal();
    let booked = 0;
    for (let open = 0; open < 3; open++) subscribeBookingSuccess(cal, () => booked++)();
    const unsubscribe = subscribeBookingSuccess(cal, () => booked++);
    fire({ uid: 'b1', startTime: '2026-10-08T12:30:00Z', endTime: '2026-10-08T13:00:00Z' });
    expect(listeners.size).toBe(1);
    expect(booked).toBe(1);
    unsubscribe();
  });

  test('passes the booking payload through', () => {
    const { cal, fire } = fakeCal();
    let got: unknown = null;
    subscribeBookingSuccess(cal, (b) => (got = b));
    fire({ uid: 'b1', title: 'Kortix demo', startTime: 'a', endTime: 'b' });
    expect(got).toEqual({ uid: 'b1', title: 'Kortix demo', startTime: 'a', endTime: 'b' });
  });
});

describe('formatBookedSlot', () => {
  test('formats the slot in the viewer time zone', () => {
    const slot = formatBookedSlot(
      { startTime: '2026-10-08T12:30:00Z', endTime: '2026-10-08T13:00:00Z' },
      'en-US',
      'Europe/Berlin',
    );
    expect(slot).not.toBeNull();
    expect(slot!.month).toBe('Oct');
    expect(slot!.day).toBe('08');
    expect(slot!.weekday).toBe('Thu');
    expect(slot!.time.replace(/\s/g, ' ')).toMatch(/^2:30\s?–\s?3:00 PM$/);
    expect(slot!.zone).toBe('GMT+2');
    expect(slot!.minutes).toBe(30);
  });

  test('returns null for a payload without valid times', () => {
    expect(formatBookedSlot({ startTime: undefined, endTime: undefined }, 'en-US')).toBeNull();
    expect(formatBookedSlot({ startTime: 'nope', endTime: 'nope' }, 'en-US')).toBeNull();
  });
});
