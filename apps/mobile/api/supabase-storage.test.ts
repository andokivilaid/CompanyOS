import { beforeEach, describe, expect, mock, test } from 'bun:test';

import { storage as asyncStorage } from '@/stores/in-memory-async-storage';
import { secureStore, secureStoreFailures } from '@/lib/testing/in-memory-secure-store';

(globalThis as { __DEV__?: boolean }).__DEV__ = false;
process.env.EXPO_PUBLIC_SUPABASE_URL = 'https://kortix.supabase.example.test';
process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY = 'anon-key-for-test';

const platform = { OS: 'ios' };
type StorageAdapter = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};
let clientOptions: { auth?: { storage?: StorageAdapter; storageKey?: string } } | undefined;

mock.module('react-native', () => ({
  Platform: platform,
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
mock.module('react-native-url-polyfill/auto', () => ({}));
mock.module('@/lib/deployment/store', () => ({ activeDeployment: null }));
mock.module('@/lib/deployment/deployment', () => ({
  resolveEndpoints: () => ({
    supabaseUrl: 'https://kortix.supabase.example.test',
    supabaseAnonKey: 'anon-key-for-test',
  }),
}));
mock.module('@/lib/utils/resolve-local-url', () => ({ resolveLocalUrl: (url: string) => url }));
mock.module('@supabase/supabase-js', () => ({
  createClient: (_url: string, _key: string, options: typeof clientOptions) => {
    clientOptions = options;
    return {
      auth: { startAutoRefresh() {}, stopAutoRefresh() {} },
      from() {},
    };
  },
}));

const { SUPABASE_AUTH_STORAGE_KEY } = await import('./supabase');

const KEY = 'sb-kortix-auth-token';
const SESSION = JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1' });

function getStorage() {
  const storage = clientOptions?.auth?.storage;
  if (!storage) throw new Error('Supabase client has no auth storage');
  return storage;
}

beforeEach(() => {
  platform.OS = 'ios';
  asyncStorage.clear();
  secureStore.clear();
  secureStoreFailures.get.clear();
  secureStoreFailures.set.clear();
  secureStoreFailures.remove.clear();
});

describe('Supabase client auth storage', () => {
  test('persists the session in the platform secure store, not AsyncStorage', async () => {
    expect(SUPABASE_AUTH_STORAGE_KEY).toBe(KEY);
    expect(clientOptions?.auth?.storageKey).toBe(KEY);
    const storage = getStorage();

    await storage.setItem(KEY, SESSION);

    expect(secureStore.get(KEY)).toBe(SESSION);
    expect(asyncStorage.has(KEY)).toBe(false);
  });

  test('migrates a session stored by an older app from AsyncStorage on read', async () => {
    const storage = getStorage();
    asyncStorage.set(KEY, SESSION);

    expect(await storage.getItem(KEY)).toBe(SESSION);

    expect(secureStore.get(KEY)).toBe(SESSION);
    expect(asyncStorage.has(KEY)).toBe(false);
  });
});
