/**
 * Error reporting for this build (rules: `reporter.ts`). `app/_layout.tsx`
 * imports it before the app's own modules.
 */
import Constants from 'expo-constants';
import { Platform } from 'react-native';

import { API_URL } from '@/api/config';

import { type ErrorHost, startErrorReporting } from './reporter';

export const report = startErrorReporting(globalThis as ErrorHost, {
  backendUrl: API_URL,
  dev: __DEV__,
  platform: Platform.OS,
  osVersion: String(Platform.Version),
  appVersion: Constants.expoConfig?.version ?? 'unknown',
});
