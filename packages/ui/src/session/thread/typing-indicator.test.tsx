import { afterEach, expect, jest, mock, test } from 'bun:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { Window } from 'happy-dom';

import { IntlTestProvider } from '../../test-utils/intl';

const win = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true });
// The orb draws on a canvas: its `paused` prop is what holds it still.
mock.module('thinking-orbs', () => ({ ThinkingOrb: ({ paused }: { paused?: boolean }) => <i data-orb={paused ? 'still' : 'moving'} /> }));
const { TypingIndicator } = await import('./typing-indicator');

afterEach(() => jest.useRealTimers());

test('a start holds the orb still; when it becomes work before its delay ends, the orb moves and the words show at once (KRTX-6061)', async () => {
  jest.useFakeTimers();
  const host = document.createElement('div');
  const root = createRoot(host);
  const draw = (props: { detail: string; detailDelayMs: number; still?: boolean }) =>
    act(async () => root.render(<IntlTestProvider locale="en"><TypingIndicator name="Kortix" {...props} /></IntlTestProvider>));
  await draw({ detail: 'Starting…', detailDelayMs: 2_000, still: true });
  expect(host.textContent).toBe('');
  expect(host.querySelector('[data-orb]')?.getAttribute('data-orb')).toBe('still');
  await act(async () => { jest.advanceTimersByTime(300); });
  await draw({ detail: 'Searching the web', detailDelayMs: 0 });
  expect(host.textContent).toBe('Searching the web');
  expect(host.querySelector('[data-orb]')?.getAttribute('data-orb')).toBe('moving');
  await act(async () => root.unmount());
});
