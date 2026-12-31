/**
 * /update-preview — dev builds only. The launch screen while an update
 * installs (over-the-air updates are off in dev). A tap goes back.
 */

import { Pressable, StyleSheet } from 'react-native';
import { Redirect, Stack, useRouter } from 'expo-router';

import { LaunchUpdateView } from '@/components/updates/LaunchUpdateScreen';

export default function UpdatePreviewRoute() {
  const router = useRouter();
  if (!__DEV__) return <Redirect href="/" />;
  return (
    <Pressable style={StyleSheet.absoluteFill} accessibilityLabel="Go back" onPress={() => router.back()}>
      <Stack.Screen options={{ headerShown: false }} />
      <LaunchUpdateView />
    </Pressable>
  );
}
