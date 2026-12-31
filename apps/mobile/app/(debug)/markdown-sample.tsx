/** /markdown-sample: dev builds only. See `components/debug/MarkdownSampleScreen.tsx`. */
import { Redirect, Stack } from 'expo-router';
import type { ComponentType } from 'react';

// Metro folds `__DEV__`, so a release bundle holds neither the screen nor its text.
const MarkdownSampleScreen: ComponentType | null = __DEV__
  ? (require('@/components/debug/MarkdownSampleScreen') as typeof import('@/components/debug/MarkdownSampleScreen'))
      .MarkdownSampleScreen
  : null;

export default function MarkdownSampleRoute() {
  if (!MarkdownSampleScreen) return <Redirect href="/" />;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <MarkdownSampleScreen />
    </>
  );
}
