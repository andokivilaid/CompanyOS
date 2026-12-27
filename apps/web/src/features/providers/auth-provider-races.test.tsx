/**
 * Auth events that land while a sign-in is still being adopted: the signed-in
 * state downloads and the reset runs asynchronously, and neither wait may hand
 * one person's state to another or bring back a session that ended (KRTX-6110).
 */
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { act, createElement } from 'react';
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
const signedInAs = (id: string) => ({ access_token: `token-${id}`, user: { id } });
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open: () => open(), opened };
};

const calls: string[] = [];
let session: Session = null;
let sessionAnswers = Promise.resolve();
let emit: (event: string, session: Session) => void = () => {};
let resetDone = Promise.resolve();

mock.module('@/lib/auth/browser-session', () => ({
  SessionUnavailableError: class extends Error {},
  getBrowserSession: () => sessionAnswers.then(() => session),
  onBrowserAuthChange: (listener: typeof emit) => {
    emit = listener;
    return () => {};
  },
}));
mock.module('@/lib/auth-token', () => ({
  setBootstrapAuthToken: () => {},
  setCachedAuthToken: (token: string | null) => void calls.push(`token:${token}`),
}));
mock.module('@/lib/auth/perform-sign-out', () => ({ performSignOut: async () => {} }));
// The provider's last step before it adopts the session it read.
let sessionRead = false;
mock.module('@/lib/supabase/mfa', () => ({ rememberValidatedUser: () => void (sessionRead = true) }));
mock.module('@/lib/auth/signed-in-state', () => ({
  adoptDeviceCaches: (id: string) => void calls.push(`adopt:${id}`),
  resetClientState: () => {
    calls.push('reset');
    return resetDone;
  },
}));

const { AuthProvider, useAuth } = await import('./auth-provider');

let root: Root;
let node: { textContent: string | null };
const Who = () => createElement('p', null, useAuth().user?.id ?? 'nobody');
async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 0))));
}
const mount = () => act(async () => root.render(createElement(AuthProvider, null, createElement(Who))));

beforeEach(() => {
  calls.length = 0;
  resetDone = Promise.resolve();
  sessionAnswers = Promise.resolve();
  // This browser last held u1's state, so u1 needs no reset.
  win.localStorage.setItem('kortix-last-user-id', 'u1');
  const element = win.document.createElement('div');
  node = element;
  root = createRoot(element as unknown as HTMLElement);
});
afterEach(async () => {
  await act(async () => root.unmount());
});

test('another person signs in while the state downloads: the first one is wiped before the second appears', async () => {
  session = signedInAs('u1');
  const answer = gate();
  sessionAnswers = answer.opened;
  await mount();
  await act(async () => {
    answer.open();
    // The first `import()` of the state is on its way: nothing of u1 is adopted yet.
    for (let i = 0; i < 50 && !sessionRead; i += 1) await Promise.resolve();
    expect(sessionRead).toBe(true);
    expect(calls).toEqual([]);
    // The other tab already wrote its own marker.
    win.localStorage.setItem('kortix-last-user-id', 'u2');
    emit('SIGNED_IN', signedInAs('u2'));
  });
  await settle();

  expect(node.textContent).toBe('u2');
  const adopted = calls.filter((call) => /^(reset|adopt)/.test(call));
  expect(adopted.at(-1)).toBe('adopt:u2');
  expect(adopted.lastIndexOf('reset')).toBeGreaterThan(adopted.lastIndexOf('adopt:u1'));
});

test('a sign-out while a sign-in is being adopted wins: the ended session is never published', async () => {
  win.localStorage.setItem('kortix-last-user-id', 'u0');
  const reset = gate();
  resetDone = reset.opened;
  session = signedInAs('u1');
  await mount();
  await settle();
  expect(calls).toContain('reset');
  expect(node.textContent).toBe('nobody');

  await act(async () => void emit('SIGNED_OUT', null));
  await act(async () => reset.open());
  await settle();

  expect(node.textContent).toBe('nobody');
  expect(calls).not.toContain('token:token-u1');
  expect(calls).not.toContain('adopt:u1');
});

test('a token refresh while the first sign-in is being adopted waits for it, and the newer token stays', async () => {
  session = signedInAs('u1');
  const answer = gate();
  sessionAnswers = answer.opened;
  sessionRead = false;
  await mount();
  await act(async () => {
    answer.open();
    for (let i = 0; i < 50 && !sessionRead; i += 1) await Promise.resolve();
    expect(sessionRead).toBe(true);
    void emit('TOKEN_REFRESHED', { access_token: 'token-u1-new', user: { id: 'u1' } });
    // Nobody is on screen before their state is adopted.
    expect(calls).toEqual([]);
  });
  await settle();

  expect(node.textContent).toBe('u1');
  expect(calls[0]).toBe('adopt:u1');
  expect(calls.at(-1)).toBe('token:token-u1-new');
});
