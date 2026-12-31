/**
 * What stopped the session, in plain words, and the way on (`lib/session/session-issue.ts`).
 * One component for the page that could not open and for the thread that stopped:
 *
 * - `page`: no conversation behind it. Centred text on the page, no box.
 * - `card`: the composer's surface, in the composer's place, under a conversation.
 *
 * The primary action is full width with the way back under it: side by side,
 * the two labels do not fit a phone (they read "Back to works").
 */
import * as React from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useColorScheme } from 'nativewind';

import { COMPOSER_CARD_CLASS } from '@/components/kortix/composer';
import { SessionDotMatrix } from '@/components/session/dot-matrix/session-dot-matrix';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import type { SessionIssue } from '@/lib/session/session-issue';
import { THEME } from '@/lib/utils/theme';

export function SessionIssueCard({
  issue,
  layout,
  onRetry,
  onRestart,
  onBack,
  busy = false,
  canManage = true,
  sessionId,
}: {
  issue: SessionIssue;
  layout: 'page' | 'card';
  /** Try again on the session as it is. Omit where only a restart helps. */
  onRetry?: () => void;
  /** Restart, or Continue for a lost session. */
  onRestart?: () => void;
  onBack?: () => void;
  /** An action runs: the session's dot matrix stands in the button. */
  busy?: boolean;
  /** The viewer may restart the session. */
  canManage?: boolean;
  /** Picks the dot matrix this session shows while it works. */
  sessionId?: string;
}) {
  const { t } = useTranslation();
  const { colorScheme } = useColorScheme();
  const onPrimary = THEME[colorScheme === 'dark' ? 'dark' : 'light'].primaryForeground;
  const page = layout === 'page';
  const restart = canManage ? onRestart : undefined;
  const action = (name: string) => t(`sessionIssue.actions.${name}`);

  const primary =
    issue === 'missing'
      ? null
      : issue === 'lost'
        ? restart && { label: action('continue'), onPress: restart }
        : onRetry
          ? {
              label: action(issue === 'signedOut' ? 'reconnect' : issue === 'stopped' ? 'resume' : 'tryAgain'),
              onPress: onRetry,
            }
          : restart && { label: action(issue === 'stopped' ? 'resume' : 'tryAgain'), onPress: restart };
  // A thread that stopped answering twice: a restart is the next thing to try.
  const secondary = issue === 'dropped' && onRetry && restart ? { label: action('restart'), onPress: restart } : null;
  const locked = !canManage && !primary && issue !== 'missing';

  return (
    <View
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className={page ? 'w-full max-w-[340px] self-center' : COMPOSER_CARD_CLASS}
      style={{ gap: page ? 24 : 14 }}>
      <View className={page ? 'items-center gap-2' : 'gap-1 px-2 pt-1.5'}>
        <Text className={page ? 'text-center font-roobert-semibold text-xl' : 'font-roobert-medium'}>
          {t(`sessionIssue.${issue}.title`)}
        </Text>
        <Text variant="muted" className={page ? 'text-center text-base leading-[23px]' : 'leading-5'}>
          {locked ? t('sessionIssue.askToRestart') : t(`sessionIssue.${issue}.message`)}
        </Text>
      </View>
      <View className="gap-2">
        {primary ? (
          <Button className="w-full rounded-full" disabled={busy} onPress={primary.onPress}>
            {busy ? <SessionDotMatrix sessionId={sessionId} size={14} color={onPrimary} /> : null}
            <Text>{busy ? action('wait') : primary.label}</Text>
          </Button>
        ) : null}
        {secondary ? (
          <Button variant="secondary" className="w-full rounded-full" disabled={busy} onPress={secondary.onPress}>
            <Text>{secondary.label}</Text>
          </Button>
        ) : null}
        {onBack ? (
          <Button variant={primary ? 'ghost' : 'secondary'} className="w-full rounded-full" onPress={onBack}>
            <Text>{action('back')}</Text>
          </Button>
        ) : null}
      </View>
    </View>
  );
}
