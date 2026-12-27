/**
 * The signed-in state's download can stall: neither arrive nor fail. The page
 * still leaves its loading frame at the sign-in deadline, and a download that
 * arrives after it changes nothing on its own (KRTX-6110).
 */
import { afterEach, beforeEach, expect, jest, mock, test } from 'bun:test';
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
const u1 = { access_token: 't1', user: { id: 'u1' } };

const calls: string[] = [];
let readSession: () => Promise<Session> = async () => null;
let emit: (event: string, session: Session) => void = () => {};

mock.module('@/lib/auth/browser-session', () => ({
  SessionUnavailableError: class extends Error {},
  getBrowserSession: () => readSession(),
  onBrowserAuthChange: (listener: typeof emit) => {
    emit = listener;
    return () => {};
  },
}));
mock.module('@/lib/auth-token', () => ({
  setBootstrapAuthToken: () => {},
  setCachedAuthToken: () => {},
}));
mock.module('@/lib/auth/perform-sign-out', () => ({ performSignOut: async () => {} }));
mock.module('@/lib/supabase/mfa', () => ({ rememberValidatedUser: () => {} }));
// The factory is the chunk's download. It arrives when a test says so, for good.
let arrive = () => {};
const arrived = new Promise<void>((resolve) => {
  arrive = resolve;
});
mock.module('@/lib/auth/signed-in-state', async () => {
  await arrived;
  return {
    adoptDeviceCaches: (id: string) => void calls.push(`adopt:${id}`),
    resetClientState: async () => void calls.push('reset'),
  };
});

const { AuthProvider, useAuth } = await import('./auth-provider');

const NOT_RESPONDING = 'Authentication is not responding. Check your connection and retry.';
let root: Root;
let auth: ReturnType<typeof useAuth>;
function Probe() {
  const value = useAuth();
  useLayoutEffect(() => {
    auth = value;
  }, [value]);
  return null;
}
const flush = () => act(async () => {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
});
async function pass(ms: number) {
  await act(async () => void jest.advanceTimersByTime(ms));
  await flush();
}
async function mount() {
  root = createRoot(win.document.createElement('div') as unknown as HTMLElement);
  await act(async () => root.render(createElement(AuthProvider, null, createElement(Probe))));
  await flush();
}

beforeEach(() => {
  jest.useFakeTimers();
  calls.length = 0;
  readSession = async () => null;
  win.localStorage.clear();
});
afterEach(async () => {
  await act(async () => root.unmount());
  jest.useRealTimers();
});

test('the session read and the download share one deadline: the retry screen comes at 15 s', async () => {
  readSession = () => new Promise((resolve) => setTimeout(() => resolve(u1), 10_000));
  await mount();
  await pass(10_000);
  await pass(4_900);
  expect(auth.isLoading).toBe(true);

  await pass(200);
  expect(auth.isLoading).toBe(false);
  expect(auth.user).toBeNull();
  expect(auth.bootstrapError?.message).toBe(NOT_RESPONDING);
});

test('a sign-in in another tab whose download stalls ends on the retry screen too', async () => {
  await mount();
  expect(auth.isLoading).toBe(false);
  await act(async () => void emit('SIGNED_IN', u1));
  await pass(15_100);
  expect(auth.user).toBeNull();
  expect(auth.bootstrapError?.message).toBe(NOT_RESPONDING);
});

test('a late download adopts nobody for the attempts it outlived; the retry adopts once', async () => {
  readSession = async () => u1;
  await mount();
  await pass(10_000);
  // Still waiting for the download when the retry replaces this attempt.
  await act(async () => void emit('SIGNED_IN', u1));
  await pass(5_100);
  expect(auth.bootstrapError?.message).toBe(NOT_RESPONDING);

  let answer = () => {};
  readSession = () => new Promise((resolve) => {
    answer = () => resolve(u1);
  });
  await act(async () => auth.retryAuth());
  expect(auth.isLoading).toBe(true);
  arrive();
  await flush();
  expect(calls).toEqual([]);
  expect(auth.user).toBeNull();

  answer();
  await flush();
  expect(calls).toEqual(['reset', 'adopt:u1']);
  expect(auth.user?.id).toBe('u1');
  expect(auth.isLoading).toBe(false);
  expect(auth.bootstrapError).toBeNull();
});

test('a sign-in after a failed read takes the retry screen away', async () => {
  readSession = () => Promise.reject(new Error('offline'));
  await mount();
  expect(auth.bootstrapError?.message).toBe('offline');
  await act(async () => void emit('SIGNED_IN', u1));
  await flush();
  expect(auth.user?.id).toBe('u1');
  expect(auth.bootstrapError).toBeNull();
});
