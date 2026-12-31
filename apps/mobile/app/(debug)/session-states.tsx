/** /session-states: dev builds only. See `components/debug/SessionStatesScreen.tsx`. */
import { Redirect, Stack } from 'expo-router';
import type { ComponentType } from 'react';

// Metro folds `__DEV__`, so a release bundle holds neither the screen nor its states.
const SessionStatesScreen: ComponentType | null = __DEV__
  ? (require('@/components/debug/SessionStatesScreen') as typeof import('@/components/debug/SessionStatesScreen'))
      .SessionStatesScreen
  : null;

export default function MarkdownSampleRoute() {
  if (!SessionStatesScreen) return <Redirect href="/" />;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <SessionStatesScreen />
    </>
  );
}
