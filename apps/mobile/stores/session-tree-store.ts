/**
 * Which session parents and drawer sections the user opened or closed
 * (KRTX-639). Only explicit choices are stored: the automatic state (the
 * active session's parent opens, a child search match opens) is computed on
 * render (`isParentExpanded`, lib/session/session-tree). Persisted via
 * AsyncStorage so sidebar section states (including Explore) survive app
 * restarts. Sign-out resets it (`resetUserStores` in hooks/useAuth.ts).
 */

import { create } from 'zustand';
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware';

import type { DrawerSectionId } from '@/lib/session/session-tree';

const STORAGE_KEY = 'kortix.sessionTree';

type AsyncStorageLike = {
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
};

function resolveAsyncStorage(): AsyncStorageLike | null {
  try {
    // Loaded lazily so Bun tests that import this store without mocking native
    // AsyncStorage run synchronously with zero native-module errors.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('@react-native-async-storage/async-storage') as
      | { default?: AsyncStorageLike }
      | AsyncStorageLike;
    const candidate = (mod && 'default' in mod ? mod.default : mod) as AsyncStorageLike | undefined;
    if (candidate && typeof candidate.getItem === 'function' && typeof candidate.setItem === 'function') {
      return candidate;
    }
  } catch {
    // No native AsyncStorage binding in this runtime.
  }
  return null;
}

const safeStorage: StateStorage = {
  getItem: async (name) => {
    try {
      const storage = resolveAsyncStorage();
      return storage ? await storage.getItem(name) : null;
    } catch {
      return null;
    }
  },
  setItem: async (name, value) => {
    try {
      const storage = resolveAsyncStorage();
      if (storage) await storage.setItem(name, value);
    } catch {
      // Ignore storage errors outside native runtime.
    }
  },
  removeItem: async (name) => {
    try {
      const storage = resolveAsyncStorage();
      if (storage) await storage.removeItem(name);
    } catch {
      // Ignore storage errors outside native runtime.
    }
  },
};

function sanitizeFlags(value: unknown): Record<string, boolean> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const next: Record<string, boolean> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === 'boolean') next[key] = entry;
  }
  return next;
}

/** `<projectId>:<parentSessionId>` — a session id is unique, the project scopes the sign-out. */
export const parentKey = (projectId: string, sessionId: string) => `${projectId}:${sessionId}`;
/** A drawer section's open/closed choice. */
export const sectionKey = (projectId: string, section: DrawerSectionId) => `${projectId}:section:${section}`;
/** The drawer's Explore section open/closed choice. */
export const exploreKey = (projectId: string) => `${projectId}:section:explore`;

interface SessionTreeState {
  /** key → the user's explicit open (true) or closed (false) choice. */
  choices: Record<string, boolean>;
  setChoice: (key: string, open: boolean) => void;
  reset: () => void;
}

export const useSessionTreeStore = create<SessionTreeState>()(
  persist(
    (set) => ({
      choices: {},
      setChoice: (key, open) =>
        set((state) => (state.choices[key] === open ? state : { choices: { ...state.choices, [key]: open } })),
      reset: () => {
        void safeStorage.removeItem(STORAGE_KEY);
        set((state) => (Object.keys(state.choices).length === 0 ? state : { choices: {} }));
      },
    }),
    {
      name: STORAGE_KEY,
      storage: createJSONStorage(() => safeStorage),
      partialize: (state) => ({ choices: state.choices }),
      onRehydrateStorage: () => (state) => {
        if (!state) return;
        state.choices = sanitizeFlags(state.choices);
      },
    },
  ),
);
