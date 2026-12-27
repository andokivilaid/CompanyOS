import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Window } from 'happy-dom';

import { useUserPreferencesStore } from '../../internal/stores/user-preferences-store';
import { contextRingVisible } from './context-ring-visibility';

// The store persists through `window.localStorage`, so a reload is: save, wipe
// the in-memory state, rehydrate from what was saved.
const browser = new Window();
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: browser });

const KEY = 'kortix-user-preferences';
const defaults = useUserPreferencesStore.getInitialState().preferences;
const visible = () => contextRingVisible(useUserPreferencesStore.getState().preferences);

async function reload(saved: string) {
  useUserPreferencesStore.setState({ preferences: defaults });
  browser.localStorage.setItem(KEY, saved);
  await useUserPreferencesStore.persist.rehydrate();
}

afterAll(() => {
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

beforeEach(() => {
  browser.localStorage.removeItem(KEY);
  useUserPreferencesStore.setState({ preferences: defaults });
});

describe('the composer context window ring', () => {
  test('shows when no preference was ever saved', () => {
    expect(visible()).toBe(true);
  });

  test('shows for a saved profile that predates the setting', async () => {
    await reload(JSON.stringify({ state: { preferences: { panelMode: 'easy' } }, version: 0 }));
    expect(visible()).toBe(true);
  });

  test('shows for a profile that saved the old off-by-default value without choosing it', async () => {
    await reload(JSON.stringify({ state: { preferences: { panelMode: 'easy', showContextRing: false } }, version: 0 }));
    expect(visible()).toBe(true);
  });

  test('an explicit opt-out hides it and survives a reload; turning it back on restores it', async () => {
    useUserPreferencesStore.getState().setShowContextRing(false);
    expect(visible()).toBe(false);
    await reload(browser.localStorage.getItem(KEY) ?? '');
    expect(visible()).toBe(false);

    useUserPreferencesStore.getState().setShowContextRing(true);
    await reload(browser.localStorage.getItem(KEY) ?? '');
    expect(visible()).toBe(true);
  });
});
