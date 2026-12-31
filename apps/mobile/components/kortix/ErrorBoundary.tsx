import * as React from 'react';
import { ScrollView, View } from 'react-native';
import { router, type ErrorBoundaryProps } from 'expo-router';
import { useColorScheme } from 'nativewind';
import { SafeAreaInsetsContext } from 'react-native-safe-area-context';

import { KortixLogo } from '@/components/kortix/KortixLogo';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { log } from '@/lib/logger';

/**
 * Branded root and route error boundary (Expo Router compatible).
 *
 * Renders a safe recovery screen without exposing raw error messages or stack
 * traces (which may contain PII or tokens) and works even if rendered above
 * `SafeAreaProvider` or `ThemeProvider`.
 */
export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  const { colorScheme } = useColorScheme();
  const scheme = colorScheme === 'dark' ? 'dark' : 'light';
  const insets = React.useContext(SafeAreaInsetsContext);
  const topInset = insets?.top ?? 24;
  const bottomInset = insets?.bottom ?? 24;

  React.useEffect(() => {
    log.error('❌ [ErrorBoundary] Unhandled render error:', error?.name ?? 'Error');
  }, [error]);

  const handleRetry = React.useCallback(() => {
    void retry();
  }, [retry]);

  const handleGoHome = React.useCallback(() => {
    try {
      router.replace('/');
    } catch (err) {
      log.warn('⚠️ [ErrorBoundary] router.replace failed:', err);
    } finally {
      void retry();
    }
  }, [retry]);

  return (
    <ScrollView
      className="flex-1 bg-background"
      bounces={false}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={{
        flexGrow: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        paddingTop: topInset + 24,
        paddingBottom: bottomInset + 24,
      }}>
      <View className="w-full max-w-xs items-center">
        <View className="mb-6">
          <KortixLogo variant="symbol" size={40} color={scheme} />
        </View>
        <Text variant="large" className="text-center">
          Something went wrong
        </Text>
        <Text variant="muted" className="mt-2 text-center">
          An unexpected error occurred. Try again or return home.
        </Text>
        <View className="mt-6 w-full gap-2">
          <Button size="lg" className="rounded-full" onPress={handleRetry}>
            <Text>Try again</Text>
          </Button>
          <Button size="lg" variant="secondary" className="rounded-full" onPress={handleGoHome}>
            <Text>Go home</Text>
          </Button>
        </View>
      </View>
    </ScrollView>
  );
}
