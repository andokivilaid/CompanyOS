/**
 * The sign-up event survives the landing door. PostHog starts seconds after
 * the page, so the URL keeps `auth_event` until the event is captured: a
 * document load in between finds it again instead of losing the sign-up.
 */
import { afterAll, beforeAll, expect, mock, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

const captured: Array<[string, Record<string, unknown> | undefined]> = [];
let posthogStarts: () => void = () => {};
const client = new Promise<unknown>((resolve) => {
  posthogStarts = () => resolve({ capture: (event: string, properties?: Record<string, unknown>) => captured.push([event, properties]) });
});
mock.module('@/lib/analytics/posthog-client', () => ({ getPostHog: () => client }));

let pathname = '/workspaces/start';
mock.module('next/navigation', () => ({
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const { AuthEventTracker } = await import('./auth-event-tracker');

const win = new Window();
let root: Root;

beforeAll(() => {
  Object.assign(globalThis, { window: win, document: win.document, navigator: win.navigator });
  win.location.href = 'https://kortix.com/workspaces/start?auth_event=signup&auth_method=google&plan=x';
  const host = win.document.createElement('div');
  win.document.body.appendChild(host);
  root = createRoot(host as unknown as Element);
});
afterAll(() => {
  act(() => root.unmount());
  win.happyDOM.abort();
});

test('the params stay until PostHog has the event, across the door, and it is sent once', async () => {
  await act(async () => root.render(<AuthEventTracker />));
  expect(captured).toHaveLength(0);
  expect(win.location.search).toContain('auth_event=signup');

  // The door's soft navigation carries the query on. Next marks its history entry.
  win.history.replaceState({ __NA: true }, '', `/workspaces${win.location.search}`);
  pathname = '/workspaces';
  await act(async () => root.render(<AuthEventTracker />));
  expect(win.location.search).toContain('auth_event=signup');

  await act(async () => {
    posthogStarts();
    await client;
  });
  expect(captured.map(([event, properties]) => [event, properties])).toEqual([
    ['auth_completed', { kind: 'signup', method: 'google' }],
  ]);
  expect(win.location.pathname + win.location.search).toBe('/workspaces?plan=x');
  // Next reads a `replaceState` without its own mark as a navigation, and drops
  // the one in flight: a new sign-up stayed on the `/settings/billing` loader.
  expect(win.history.state).toEqual({ __NA: true });
});
