'use client';

import { useUserPreferencesStore, type UserPreferences } from '../../internal/stores/user-preferences-store';

/** The composer's context window ring shows unless the person turned it off. */
export function contextRingVisible(preferences: Pick<UserPreferences, 'hideContextRing'>): boolean {
  return preferences.hideContextRing !== true;
}

export function useContextRingVisible(): boolean {
  return useUserPreferencesStore((s) => contextRingVisible(s.preferences));
}
