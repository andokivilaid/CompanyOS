/**
 * The landing with the root layout's real `AuthProvider` (KRTX-6110): what each
 * kind of visitor sees, that the document reads the session once, and that a
 * signed-out one never downloads the signed-in state.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Window } from 'happy-dom';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });
const win = new Window({ url: 'https://kortix.test/' });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  navigator: win.navigator,
  localStorage: win.localStorage,
  sessionStorage: win.sessionStorage,
});

type Session = { access_token: string; user: { id: string } } | null;
let session: Session = null;
let sessionReads = 0;
let stateDownloads = 0;
let answer = () => {};
const replaced: string[] = [];

mock.module('@/lib/auth/browser-session', () => ({
  SessionUnavailableError: class extends Error {},
  getBrowserSession: () => {
    sessionReads += 1;
    return new Promise<Session>((resolve) => {
      answer = () => resolve(session);
    });
  },
  onBrowserAuthChange: () => () => {},
}));
mock.module('@/lib/auth/signed-in-state', () => {
  stateDownloads += 1;
  return { adoptDeviceCaches: () => {}, resetClientState: async () => {} };
});
mock.module('@/lib/auth/perform-sign-out', () => ({ performSignOut: async () => {} }));
mock.module('@/lib/supabase/mfa', () => ({ rememberValidatedUser: () => {} }));
mock.module('next/navigation', () => ({ useRouter: () => ({ replace: (path: string) => void replaced.push(path) }) }));
mock.module('@/components/projects/project-pending-screen', () => ({
  ProjectPendingScreen: () => createElement('div', { 'data-pending': '' }),
}));

const { AuthProvider } = await import('@/features/providers/auth-provider');
const { LandingAuthGate } = await import('./landing-auth-gate');

let root: Root;
let container: { querySelector(selector: string): unknown };
const settle = async () => {
  for (let i = 0; i < 5; i += 1) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
};
const landing = () => container.querySelector('main') !== null;
const pending = () => container.querySelector('[data-pending]') !== null;
const Landing = createElement(LandingAuthGate, null, createElement('main'));
const DeepPage = createElement('article');

/** Renders `page` under the one provider, as a client navigation does. */
const show = (page: ReactNode) => act(async () => root.render(createElement(AuthProvider, null, page)));

beforeEach(() => {
  session = null;
  sessionReads = 0;
  replaced.length = 0;
  win.localStorage.clear();
  win.document.cookie = 'kortix-session-present-3000=; path=/; max-age=0';
  const node = win.document.createElement('div');
  container = node;
  root = createRoot(node as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

test('no cookie: the landing shows at once and nothing of the app downloads', async () => {
  await show(Landing);
  expect(landing()).toBe(true);
  await act(async () => answer());
  await settle();
  expect(landing()).toBe(true);
  expect(replaced).toEqual([]);
  expect(stateDownloads).toBe(0);
});

test('stale cookie: held until the session read answers signed out, then released', async () => {
  win.document.cookie = 'kortix-session-present-3000=1; path=/';
  await show(Landing);
  expect([landing(), pending()]).toEqual([false, true]);
  await act(async () => answer());
  await settle();
  expect([landing(), pending()]).toEqual([true, false]);
  expect(replaced).toEqual([]);
});

test('refreshed session: replaced into the app once, and the landing never shows', async () => {
  win.document.cookie = 'kortix-session-present-3000=1; path=/';
  session = { access_token: 't', user: { id: 'u1' } };
  await show(Landing);
  expect(landing()).toBe(false);
  await act(async () => answer());
  await settle();
  expect([landing(), pending()]).toEqual([false, true]);
  expect(replaced).toHaveLength(1);
  expect(replaced[0]).toStartWith('/workspaces');
});

test('a signed-in visitor stays on a deep marketing page, and moving on reads no second session', async () => {
  session = { access_token: 't', user: { id: 'u1' } };
  await show(DeepPage);
  await act(async () => answer());
  await settle();
  expect(replaced).toEqual([]);

  await show(createElement('section'));
  await show(DeepPage);
  await settle();
  expect(sessionReads).toBe(1);
});
