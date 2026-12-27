import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';

import { log } from '@/lib/logger';

/**
 * Supabase auth session storage. On iOS and Android the session lives in the
 * platform secure store (Keychain / Android Keystore) through expo-secure-store,
 * not in plaintext AsyncStorage. Web has no secure store, so it uses
 * AsyncStorage (localStorage on web) as before.
 *
 * Sessions written by older app versions sit in AsyncStorage. The first read
 * moves them into the secure store and deletes the plaintext copy. When the
 * move fails the plaintext copy is still deleted: the user signs in again
 * instead of keeping tokens unprotected on disk.
 */
const secureStoreOptions: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY,
};

function usesSecureStore(): boolean {
  return Platform.OS !== 'web';
}

async function removeLegacy(key: string): Promise<void> {
  try {
    await AsyncStorage.removeItem(key);
  } catch (error) {
    log.warn('⚠️ Could not remove the legacy session from AsyncStorage:', error);
  }
}

async function migrateLegacy(key: string): Promise<void> {
  let legacy: string | null;
  try {
    legacy = await AsyncStorage.getItem(key);
  } catch {
    return;
  }
  if (legacy === null) return;
  try {
    if ((await SecureStore.getItemAsync(key, secureStoreOptions)) === null) {
      await SecureStore.setItemAsync(key, legacy, secureStoreOptions);
    }
  } catch (error) {
    log.warn('⚠️ Could not move the session to secure storage:', error);
  } finally {
    await removeLegacy(key);
  }
}

export const sessionStorage = {
  async getItem(key: string): Promise<string | null> {
    if (!usesSecureStore()) return AsyncStorage.getItem(key);
    await migrateLegacy(key);
    try {
      return await SecureStore.getItemAsync(key, secureStoreOptions);
    } catch (error) {
      log.warn('⚠️ Could not read the session from secure storage:', error);
      return null;
    }
  },

  async setItem(key: string, value: string): Promise<void> {
    if (!usesSecureStore()) {
      await AsyncStorage.setItem(key, value);
      return;
    }
    await SecureStore.setItemAsync(key, value, secureStoreOptions);
    await removeLegacy(key);
  },

  async removeItem(key: string): Promise<void> {
    if (!usesSecureStore()) {
      await AsyncStorage.removeItem(key);
      return;
    }
    try {
      await SecureStore.deleteItemAsync(key, secureStoreOptions);
    } finally {
      await removeLegacy(key);
    }
  },
};

/**
 * Delete every copy of the Supabase session for `storageKey`, including the
 * PKCE verifier and any legacy AsyncStorage copy. Never throws.
 */
export async function clearStoredSession(storageKey: string | undefined): Promise<void> {
  if (!storageKey) return;
  await Promise.allSettled([
    sessionStorage.removeItem(storageKey),
    sessionStorage.removeItem(`${storageKey}-code-verifier`),
  ]);
}
