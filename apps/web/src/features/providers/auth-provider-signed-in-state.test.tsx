/**
 * The signed-in client state is its own chunk (KRTX-6110): a signed-out page
 * never asks for it, and a user is published only once it is here.
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, createElement, useLayoutEffect } from 'react';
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
type Listener = (event: string, session: Session) => void;

const calls: string[] = [];
let session: Session = null;
let listener: Listener = () => {};

class SessionUnavailableError extends Error {}
mock.module('@/lib/auth/browser-session', () => ({
  SessionUnavailableError,
  getBrowserSession: async () => session,
  onBrowserAuthChange: (next: Listener) => {
    listener = next;
    return () => {};
  },
}));
mock.module('@/lib/auth-token', () => ({
  setBootstrapAuthToken: () => {},
  setCachedAuthToken: (token: string | null) => void calls.push(`token:${token}`),
}));
mock.module('@/lib/auth/perform-sign-out', () => ({ performSignOut: async () => {} }));
mock.module('@/lib/supabase/mfa', () => ({ rememberValidatedUser: () => {} }));
// The factory runs at the first `import()`: that is the chunk's download.
let downloads = 0;
mock.module('@/lib/auth/signed-in-state', () => {
  downloads += 1;
  throw new Error('Failed to load chunk');
});
const downloadWorks = () =>
  mock.module('@/lib/auth/signed-in-state', () => ({
    adoptDeviceCaches: (id: string) => void calls.push(`adopt:${id}`),
    resetClientState: async () => void calls.push('reset'),
  }));

const { AuthProvider, useAuth } = await import('./auth-provider');

let root: Root;
let published: string | null = null;
let auth: ReturnType<typeof useAuth>;
function Probe() {
  const value = useAuth();
  useLayoutEffect(() => {
    auth = value;
    const id = value.user?.id ?? null;
    if (id && id !== published) calls.push(`publish:${id}`);
    published = id;
  }, [value]);
  return null;
}
async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
}
async function mount() {
  root = createRoot(win.document.createElement('div') as unknown as HTMLElement);
  await act(async () => root.render(createElement(AuthProvider, null, createElement(Probe))));
  await settle();
}

beforeEach(() => {
  calls.length = 0;
  published = null;
  session = null;
  win.localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
});

test('signed out: the page settles and never touches the signed-in state', async () => {
  await mount();
  expect(auth.isLoading).toBe(false);
  expect(auth.user).toBeNull();
  expect(downloads).toBe(0);
});

test('the state does not download: no user is published, and the retry screen gets a way out', async () => {
  session = { access_token: 't1', user: { id: 'u1' } };
  await mount();
  expect(downloads).toBe(1);
  expect(auth.user).toBeNull();
  expect(auth.isLoading).toBe(false);
  expect(auth.bootstrapError?.message).toBe('Authentication is not responding. Check your connection and retry.');

  downloadWorks();
  await act(async () => auth.retryAuth());
  await settle();
  expect(auth.bootstrapError).toBeNull();
  expect(auth.user?.id).toBe('u1');
});

test('signed in: the reset and the device caches run before the user is published', async () => {
  session = { access_token: 't1', user: { id: 'u1' } };
  await mount();
  const order = calls.filter((call) => !call.startsWith('token:'));
  // No marker on this device: the state on it is of an unknown person.
  expect(order).toEqual(['reset', 'adopt:u1', 'publish:u1']);
});

test('another tab signs in as someone else: tokens are fenced, then the state resets, then the user changes', async () => {
  session = { access_token: 't1', user: { id: 'u1' } };
  await mount();
  calls.length = 0;
  await act(async () => listener('SIGNED_IN', { access_token: 't2', user: { id: 'u2' } }));
  await settle();
  expect(calls).toEqual([
    'token:null',
    'reset',
    'adopt:u2',
    'token:t2',
    'publish:u2',
  ]);
});
