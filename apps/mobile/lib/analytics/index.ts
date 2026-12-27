/**
 * The app's analytics instance (rules: `config.ts`, client: `analytics.ts`).
 * `useAuth` reports the person, `AnalyticsScreens` the routes, and this file
 * reports `app_opened`.
 */
import Constants from 'expo-constants';
import { AppState, type AppStateStatus, Platform } from 'react-native';

import { API_URL } from '@/api/config';

import { createAnalytics } from './analytics';
import { posthogProjectFor } from './config';

export const analytics = createAnalytics(
  posthogProjectFor({
    backendUrl: API_URL,
    dev: __DEV__,
    // Literal `process.env.EXPO_PUBLIC_*` reads: the only form Expo inlines.
    localKey: process.env.EXPO_PUBLIC_POSTHOG_KEY,
    localHost: process.env.EXPO_PUBLIC_POSTHOG_HOST,
  }),
  {
    platform: Platform.OS,
    appVersion: Constants.expoConfig?.version ?? 'unknown',
  },
);

// A launch in the background (a push, a background fetch) is not an open: the
// first time the app is active is. `inactive` (the iOS app switcher,
// notification center) is not a new open either: only a return from `background` is.
let opened = false;
let wasInBackground = AppState.currentState !== 'active';
const appOpened = (): void => {
  analytics.track('app_opened', { launch: opened ? 'resume' : 'cold' });
  opened = true;
  wasInBackground = false;
};
if (!wasInBackground) appOpened();
AppState.addEventListener('change', (next: AppStateStatus) => {
  if (next === 'background') wasInBackground = true;
  if (next === 'active' && wasInBackground) appOpened();
});
