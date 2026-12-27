/**
 * The loop details card stays inside the viewport with long content.
 *
 * The regression: a loop with a multi-paragraph prompt or a long unbroken
 * identifier drew a card taller than the window, and the identifier ran past
 * the card's clipped right edge. happy-dom has no layout, so this checks the
 * DOM contract the browser lays out: a viewport-bounded card, one scroll
 * region that holds the long text with wrapping on, and the actions outside it.
 */
import type { SessionReminder } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, jest, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
  value: true,
  configurable: true,
});

const win = new Window({ width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
globals.window = win;
globals.document = win.document;
globals.navigator = win.navigator;
globals.getComputedStyle = win.getComputedStyle.bind(win);
globals.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
globals.cancelAnimationFrame = (id: number) => clearTimeout(id);
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && !(key in globals)) globals[key] = Reflect.get(win, key);
}
// Base UI creates events by bare global name; happy-dom dispatches only its own.
for (const key of [
  'Event',
  'CustomEvent',
  'FocusEvent',
  'KeyboardEvent',
  'MouseEvent',
  'PointerEvent',
]) {
  globals[key] = Reflect.get(win, key);
}
Object.assign(win, {
  setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay),
  clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
});

const LONG_ID = `err_${'a1b2c3d4'.repeat(12)}`;
/** An unnamed loop's title is its prompt's first line: one long line with the identifier in it. */
const LONG_LINE = `Check the nightly build. ${'Read each failing step and its log. '.repeat(8)}Report ${LONG_ID}.`;
const LONG_PROMPT = [
  `Check the nightly build and report every failure. ${'Read each failing step and its log. '.repeat(8)}`,
  `If a step fails with ${LONG_ID}, open the run and record the step name.`,
  'Then post one summary with the counts.',
].join('\n\n');

function reminder(id: string, name: string | null, prompt: string): SessionReminder {
  return {
    id,
    session_id: 'session-1',
    name,
    prompt,
    every: '1h',
    every_seconds: 3600,
    cron: null,
    timezone: 'UTC',
    at: null,
    state: 'active',
    next_fire_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    last_fired_at: null,
    last_status: null,
    last_error: null,
    created_by: null,
    created_at: null,
  };
}

const REMINDERS = [
  reminder('reminder.long', null, `${LONG_LINE}\n\nThen post one summary.`),
  reminder('reminder.named', 'Nightly report', LONG_PROMPT),
  reminder('reminder.short', 'Standup', 'Post the standup notes.'),
];
const mutation = { isPending: false, mutate: () => undefined };

const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: () => ({ enabled: true }),
  useNow: () => Date.now(),
  useSessionWorking: () => ({ state: 'idle' }),
  useSessionReminders: () => ({
    data: { reminders: REMINDERS },
    refetch: async () => undefined,
    update: mutation,
    run: mutation,
    remove: mutation,
  }),
}));
mock.module('../../i18n', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}));
mock.module('../../internal/layout/project-settings-nav', () => ({
  useCapabilityAccess: () => ({ tabs: ['reminders'] }),
}));
mock.module('../../internal/components/hover-prefetch-link', () => ({
  HoverPrefetchLink: ({ children, ...props }: React.ComponentProps<'a'>) => (
    <a {...props}>{children}</a>
  ),
}));

const { SessionRemindersIndicator } = await import('./session-reminders-indicator');
const { SessionIdsProvider } = await import('../../providers/session-ids');

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  jest.useRealTimers();
  win.document.body.innerHTML = '';
});

/** The element `selector` names, or a failure that says which one is missing. */
function one(scope: ParentNode, selector: string): HTMLElement {
  const el = scope.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`no ${selector}`);
  return el;
}

/** The first `<p>` under `scope` whose text matches, or a failure. */
function paragraph(scope: ParentNode, match: (text: string) => boolean): HTMLParagraphElement {
  const p = [...scope.querySelectorAll('p')].find((el) => match(el.textContent ?? ''));
  if (!p) throw new Error('no matching paragraph');
  return p;
}

async function openCard(name: string): Promise<HTMLElement> {
  jest.useFakeTimers();
  const host = document.createElement('div');
  document.body.appendChild(host);
  const created = createRoot(host);
  root = created;
  await act(async () =>
    created.render(
      <QueryClientProvider client={new QueryClient()}>
        <SessionIdsProvider projectId="project-1" sessionId="session-1">
          <SessionRemindersIndicator runtimeSessionId="runtime-1" />
        </SessionIdsProvider>
      </QueryClientProvider>,
    ),
  );
  const chip = one(document, '[data-testid="session-reminders-chip"]');
  await act(async () => chip.click());
  const rows = [...document.querySelectorAll<HTMLElement>('[data-testid="session-reminder-row"]')];
  const row = rows.find((el) => el.textContent?.includes(name));
  if (!row) throw new Error(`no row for ${name}`);
  await act(async () => {
    // React's onPointerEnter listens for pointerover.
    row.dispatchEvent(new PointerEvent('pointerover', { pointerType: 'mouse', bubbles: true }));
    jest.advanceTimersByTime(300);
  });
  return one(document, '[data-testid="session-reminder-card"]');
}

/** The scroll region of the card and the text it must hold, with wrapping on for long tokens. */
function expectBoundedAndScrollable(card: HTMLElement) {
  // Bounded by the viewport minus the 8px edge the card keeps on both sides.
  expect(card.style.maxHeight).toBe('calc(100dvh - 16px)');
  const body = one(card, '[data-testid="session-reminder-card-body"]');
  expect(body.className).toContain('overflow-y-auto');
  expect(body.className).toContain('min-h-0');
  expect(paragraph(body, (text) => text.includes(LONG_ID)).className).toContain('wrap-break-word');
  // Pause, Remove and Open stay outside the scroll region, so long content never covers them.
  for (const label of ['pause', 'remove']) {
    const button = [...card.querySelectorAll('button')].find((b) => b.textContent === label);
    if (!button) throw new Error(`no ${label} button`);
    expect(body.contains(button)).toBe(false);
  }
  expect(body.contains(one(card, 'a[aria-label="openInReminders"]'))).toBe(false);
}

test('an unnamed loop with a long prompt keeps its title in a bounded, wrapping scroll region', async () => {
  const card = await openCard('Check the nightly build');
  expectBoundedAndScrollable(card);
  // The title is the first line; the later paragraphs show below it, once.
  const body = one(card, '[data-testid="session-reminder-card-body"]');
  expect(body.textContent).toContain('Then post one summary.');
  expect(body.textContent?.split(LONG_ID)).toHaveLength(2);
});

test('a named loop shows its whole long prompt in the scroll region, not clamped to 4 lines', async () => {
  const card = await openCard('Nightly report');
  expectBoundedAndScrollable(card);
  expect(paragraph(card, (text) => text === LONG_PROMPT).className).not.toContain('line-clamp');
});

test('a short loop keeps the compact card, and each row opens its own details', async () => {
  const card = await openCard('Standup');
  expect(card.textContent).toContain('Post the standup notes.');
  expect(card.textContent).not.toContain('Nightly report');
});
