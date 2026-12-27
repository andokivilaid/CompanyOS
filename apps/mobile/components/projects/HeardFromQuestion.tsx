/**
 * "How did you hear about Kortix?" — one question on `/new`, before the
 * create screen, for a person with no workspace and no invitation
 * (`asksHeardFrom`, `lib/onboarding/onboarding.ts`). One tap answers it, Skip
 * passes over it, and it is asked once per user on this phone. The answers
 * are the web's (`@kortix/shared/heard-from`), so one chart counts both.
 */

import * as React from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { HEARD_FROM, HEARD_FROM_NAMES, type HeardFrom } from '@kortix/shared/heard-from';

import { SettingsGroup, SettingsPage, SettingsRow } from '@/components/kortix/settings-list';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useLanguage } from '@/contexts';
import { analytics } from '@/lib/analytics';
import { haptics } from '@/lib/haptics';
import {
  type AppIcon,
  DotsThreeIcon,
  GithubLogoIcon,
  GoogleLogoIcon,
  LinkedinLogoIcon,
  RedditLogoIcon,
  SparkleIcon,
  TiktokLogoIcon,
  UsersIcon,
  XLogoIcon,
  YoutubeLogoIcon,
} from '@/lib/icons';

const ICONS: Record<HeardFrom, AppIcon> = {
  youtube: YoutubeLogoIcon,
  x: XLogoIcon,
  linkedin: LinkedinLogoIcon,
  tiktok: TiktokLogoIcon,
  reddit: RedditLogoIcon,
  github: GithubLogoIcon,
  google_search: GoogleLogoIcon,
  ai_assistant: SparkleIcon,
  friend_or_colleague: UsersIcon,
  other: DotsThreeIcon,
};

export function HeardFromQuestion({ onDone }: { onDone: () => void }) {
  const insets = useSafeAreaInsets();
  const { t } = useLanguage();

  const answer = (given: HeardFrom | 'skipped') => {
    haptics.tap();
    analytics.track('signup_question_answered', { question: 'heard_from', answer: given });
    onDone();
  };

  return (
    <View className="flex-1 bg-background">
      <SettingsPage
        paddingBottom={24}
        header={
          <Text
            variant="h1"
            className="px-3 pb-2 text-left font-semibold"
            textBreakStrategy="balanced"
            lineBreakStrategyIOS="standard">
            {t('workspace.heardFrom.title', 'How did you hear about Kortix?')}
          </Text>
        }>
        <SettingsGroup>
          {HEARD_FROM.map((id) => (
            <SettingsRow
              key={id}
              icon={ICONS[id]}
              label={HEARD_FROM_NAMES[id] ?? t(`workspace.heardFrom.${id}`)}
              right={null}
              onPress={() => answer(id)}
            />
          ))}
        </SettingsGroup>
      </SettingsPage>
      <View className="bg-background px-5 pt-3" style={{ paddingBottom: Math.max(insets.bottom, 16) }}>
        <Button variant="secondary" size="lg" className="rounded-full" onPress={() => answer('skipped')}>
          <Text>{t('workspace.heardFrom.skip', 'Skip')}</Text>
        </Button>
      </View>
    </View>
  );
}
