import { beforeEach, describe, expect, mock, test } from 'bun:test';

import { storage as asyncStorage } from '@/stores/in-memory-async-storage';
import { secureStore, secureStoreFailures } from '@/lib/testing/in-memory-secure-store';

(globalThis as { __DEV__?: boolean }).__DEV__ = false;

// The storage adapter reads Platform.OS; tests switch it between native and web.
const platform = { OS: 'ios' };
mock.module('react-native', () => ({ Platform: platform }));

const { sessionStorage, clearStoredSession } = await import('./session-storage');

const KEY = 'sb-kortix-auth-token';
const SESSION = JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1' });

beforeEach(() => {
  platform.OS = 'ios';
  asyncStorage.clear();
  secureStore.clear();
  secureStoreFailures.get.clear();
  secureStoreFailures.set.clear();
  secureStoreFailures.remove.clear();
});

describe('native session storage', () => {
  test('writes the session to the secure store and never to AsyncStorage', async () => {
    await sessionStorage.setItem(KEY, SESSION);

    expect(secureStore.get(KEY)).toBe(SESSION);
    expect(asyncStorage.has(KEY)).toBe(false);
    expect(await sessionStorage.getItem(KEY)).toBe(SESSION);
  });

  test('moves a legacy AsyncStorage session into the secure store and removes the plaintext copy', async () => {
    asyncStorage.set(KEY, SESSION);

    expect(await sessionStorage.getItem(KEY)).toBe(SESSION);

    expect(secureStore.get(KEY)).toBe(SESSION);
    expect(asyncStorage.has(KEY)).toBe(false);
  });

  test('keeps an existing secure session over a stale legacy copy and removes the legacy copy', async () => {
    secureStore.set(KEY, SESSION);
    asyncStorage.set(KEY, JSON.stringify({ access_token: 'old' }));

    expect(await sessionStorage.getItem(KEY)).toBe(SESSION);

    expect(secureStore.get(KEY)).toBe(SESSION);
    expect(asyncStorage.has(KEY)).toBe(false);
  });

  test('a failed migration leaves no plaintext token and signs out without throwing', async () => {
    asyncStorage.set(KEY, SESSION);
    secureStoreFailures.set.add(KEY);

    expect(await sessionStorage.getItem(KEY)).toBeNull();

    expect(asyncStorage.has(KEY)).toBe(false);
    expect(secureStore.has(KEY)).toBe(false);
  });

  test('a secure-store read error signs out without throwing', async () => {
    secureStore.set(KEY, SESSION);
    secureStoreFailures.get.add(KEY);

    expect(await sessionStorage.getItem(KEY)).toBeNull();
  });

  test('removeItem deletes the secure copy and any legacy AsyncStorage copy', async () => {
    secureStore.set(KEY, SESSION);
    asyncStorage.set(KEY, SESSION);

    await sessionStorage.removeItem(KEY);

    expect(secureStore.has(KEY)).toBe(false);
    expect(asyncStorage.has(KEY)).toBe(false);
  });

  test('clearStoredSession removes the session and the PKCE code verifier', async () => {
    secureStore.set(KEY, SESSION);
    secureStore.set(`${KEY}-code-verifier`, 'verifier');
    asyncStorage.set(KEY, SESSION);

    await clearStoredSession(KEY);

    expect(secureStore.has(KEY)).toBe(false);
    expect(secureStore.has(`${KEY}-code-verifier`)).toBe(false);
    expect(asyncStorage.has(KEY)).toBe(false);
  });
});

describe('web session storage', () => {
  test('keeps using AsyncStorage on web, where no secure store exists', async () => {
    platform.OS = 'web';

    await sessionStorage.setItem(KEY, SESSION);

    expect(asyncStorage.get(KEY)).toBe(SESSION);
    expect(secureStore.has(KEY)).toBe(false);
    expect(await sessionStorage.getItem(KEY)).toBe(SESSION);

    await sessionStorage.removeItem(KEY);
    expect(asyncStorage.has(KEY)).toBe(false);
  });
});
