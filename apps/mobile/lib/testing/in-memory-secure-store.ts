import { mock } from 'bun:test';

// Test-only. One in-memory SecureStore for every test. Bun shares one module
// registry across the whole `bun test` process, so only this module registers
// the expo-secure-store mock (like stores/in-memory-async-storage.ts does for
// AsyncStorage).
export const secureStore = new Map<string, string>();

/** Keys whose operation throws, to exercise secure-store failures. */
export const secureStoreFailures = {
  get: new Set<string>(),
  set: new Set<string>(),
  remove: new Set<string>(),
};

function failIf(op: keyof typeof secureStoreFailures, key: string) {
  if (secureStoreFailures[op].has(key)) {
    throw new Error(`SecureStore ${op} failed for ${key}`);
  }
}

mock.module('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
  getItemAsync: async (key: string) => {
    failIf('get', key);
    return secureStore.get(key) ?? null;
  },
  setItemAsync: async (key: string, value: string) => {
    failIf('set', key);
    secureStore.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    failIf('remove', key);
    secureStore.delete(key);
  },
}));
