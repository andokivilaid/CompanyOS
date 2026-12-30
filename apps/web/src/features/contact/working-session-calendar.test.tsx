import { afterEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window();
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);

let calendars: Array<{ calLink: string; config: Record<string, unknown> }> = [];
mock.module('@calcom/embed-react', () => ({
  default: (props: { calLink: string; config: Record<string, unknown> }) => {
    calendars.push(props);
    return <div data-testid="calendar" />;
  },
  getCalApi: async () => () => {},
}));

// After the window exists: react-dom decides at load whether the DOM fires `input` events.
const { createRoot, hydrateRoot } = await import('react-dom/client');
const { renderToString } = await import('react-dom/server');
const { WorkingSessionBooking } = await import('./working-session-calendar');

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  calendars = [];
  document.body.innerHTML = '';
});

const booking = (
  <WorkingSessionBooking title="Book" loading="Loading" unavailable="Gone" openCalendar="Open" />
);

async function submit(email: string) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(booking);
  });
  const input = host.querySelector('input');
  if (!input) throw new Error('The booking has no email field');
  expect(calendars).toHaveLength(0);
  await act(async () => {
    Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')?.set?.call(input, email);
    input.dispatchEvent(new win.Event('input', { bubbles: true }) as unknown as Event);
  });
  await act(async () => host.querySelector('button')?.click());
  return { host, input };
}

for (const [email, message] of [
  ['test@gmail.com', 'Use your company email, not a personal one like Gmail.'],
  ['TEST@Outlook.com', 'Use your company email, not a personal one like Gmail.'],
  ['test@yahoo.es', 'Use your company email, not a personal one like Gmail.'],
  ['test@privaterelay.appleid.com', 'Use your company email, not a personal one like Gmail.'],
  ['test@', 'Enter a valid email address.'],
  ['test@acme-example', 'Enter a valid email address.'],
  ['test@acme..com', 'Enter a valid email address.'],
]) {
  test(`${email} shows the error on the field and never opens the calendar`, async () => {
    const { host, input } = await submit(email);
    const alert = host.querySelector('[role="alert"]');
    expect(alert?.textContent).toBe(message);
    expect(input.getAttribute('aria-describedby')).toBe(alert?.id ?? '');
    expect(document.activeElement).toBe(input);
    expect(calendars).toHaveLength(0);
  });
}

test('a company address opens the team calendar with that address filled in', async () => {
  const { host } = await submit('  test@mail.acme-example.com ');
  expect(host.querySelector('form')).toBeNull();
  expect(calendars.at(-1)?.calLink).toBe('team/kortix/intro');
  expect(calendars.at(-1)?.config.email).toBe('test@mail.acme-example.com');
  expect(host.contains(document.activeElement)).toBe(true);
});

test('an address typed before the page hydrates still books', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  host.innerHTML = renderToString(booking);
  const input = host.querySelector('input');
  const button = host.querySelector('button');
  if (!input || !button) throw new Error('The booking has no email form');
  expect(button.disabled).toBe(true);
  input.value = 'test@acme-example.com';
  await act(async () => {
    root = hydrateRoot(host, booking);
  });
  expect(button.disabled).toBe(false);
  await act(async () => button.click());
  expect(calendars.at(-1)?.config.email).toBe('test@acme-example.com');
});

test('editing while the domain list loads never books the old address', async () => {
  const host = document.createElement('div');
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(booking);
  });
  const input = host.querySelector('input');
  if (!input) throw new Error('Missing email field');
  await act(async () => {
    input.value = 'first@acme-example.com';
    host.querySelector('button')?.click();
    input.value = 'second@gmail.com';
  });
  expect(calendars).toHaveLength(0);
  expect(host.querySelector('button')?.disabled).toBe(false);
  await act(async () => host.querySelector('button')?.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toContain('company email');
});
