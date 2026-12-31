/**
 * A thread whose messages have not arrived: the loader while they load, then
 * one line and Try again when the read failed or never answered.
 */
import * as React from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';

import { KortixLoader } from '@/components/kortix/kortix-loader';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';

export function TranscriptPlaceholder({ state, onRetry }: { state: 'loading' | 'slow' | 'error'; onRetry: () => void }) {
  const { t } = useTranslation();
  return (
    <View pointerEvents="box-none" style={FILL_CENTERED}>
      {state === 'loading' ? (
        <View accessible accessibilityRole="progressbar" accessibilityLabel="Loading messages">
          <KortixLoader />
        </View>
      ) : (
        <View className="items-center gap-4 px-8">
          <Text variant="muted" className="text-center text-base">
            {t(state === 'error' ? 'sessionIssue.messagesFailed' : 'sessionIssue.messagesSlow')}
          </Text>
          <Button variant="secondary" className="rounded-full" onPress={onRetry}>
            <Text>{t('sessionIssue.actions.tryAgain')}</Text>
          </Button>
        </View>
      )}
    </View>
  );
}

const FILL_CENTERED = {
  position: 'absolute',
  top: 0,
  left: 0,
  right: 0,
  bottom: 0,
  alignItems: 'center',
  justifyContent: 'center',
} as const;
