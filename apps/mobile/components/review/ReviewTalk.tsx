/**
 * Review v2 in the review sheet: talk to the agent without leaving Review
 * (web: `review-composer.tsx`, `review-choices.tsx`).
 *
 * - `ReviewChoices`: the agent's choices as numbered rows, "Recommended"
 *   muted under the one it recommends. A tap picks it; the caller decides
 *   what a pick does (a "Merge it" choice merges, anything else asks for
 *   changes with the label).
 * - `ReviewReplyComposer`: "What should the agent do next?" with Ask and Ask
 *   for changes. A send clears the box and shows "Sent to the session · Open
 *   session" at once; a failure puts the text back and hides the line.
 */
import * as React from 'react';
import { View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { ChangeRequestReplyMode } from '@kortix/sdk';

import { SheetTextInput } from '@/components/kortix/SheetInput';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';

export function ReviewChoices({
  choices,
  onChoose,
}: {
  choices: { label: string; recommended: boolean }[];
  onChoose: (index: number) => void;
}) {
  const { t } = useTranslation();
  if (choices.length === 0) return null;
  return (
    <SettingsGroup title={t('review.v2.choices.title')}>
      {choices.map((choice, index) => (
        <SettingsRow
          key={`${index}-${choice.label}`}
          leading={
            <Text variant="muted" className="w-5 text-center tabular-nums">
              {index + 1}
            </Text>
          }
          label={choice.label}
          description={choice.recommended ? t('review.v2.choices.recommended') : undefined}
          multiline
          right={null}
          accessibilityLabel={
            choice.recommended ? `${index + 1}. ${choice.label}, ${t('review.v2.choices.recommended')}` : `${index + 1}. ${choice.label}`
          }
          onPress={() => {
            haptics.tap();
            onChoose(index);
          }}
        />
      ))}
    </SettingsGroup>
  );
}

export function ReviewReplyComposer({
  canAskChanges,
  onSend,
  sent,
  onTyping,
  onOpenSession,
}: {
  /** Ask for changes shows only to a viewer who may request changes. */
  canAskChanges: boolean;
  /** Rejects when the server refuses; the box then gets its text back. */
  onSend: (mode: ChangeRequestReplyMode, text: string) => Promise<unknown>;
  /** The last reply went out (optimistic: true from the tap). */
  sent: boolean;
  onTyping: () => void;
  onOpenSession?: () => void;
}) {
  const { t } = useTranslation();
  const [text, setText] = React.useState('');
  const send = (mode: ChangeRequestReplyMode) => {
    const body = text.trim();
    if (!body) return;
    haptics.tap();
    setText('');
    onSend(mode, body).catch(() => setText((current) => current || body));
  };
  const empty = text.trim().length === 0;
  return (
    <View className="gap-3">
      <SheetTextInput
        value={text}
        onChangeText={(next) => {
          setText(next);
          if (next) onTyping();
        }}
        placeholder={t('review.v2.composer.placeholder')}
        accessibilityLabel={t('review.v2.composer.label')}
        multiline
        maxLength={4000}
      />
      <View className="flex-row gap-3">
        <Button
          testID="composer-ask"
          variant="secondary"
          size="lg"
          className="flex-1 rounded-full"
          disabled={empty}
          onPress={() => send('ask')}>
          <Text>{t('review.v2.composer.ask')}</Text>
        </Button>
        {canAskChanges ? (
          <Button
            testID="composer-changes"
            size="lg"
            className="flex-1 rounded-full"
            disabled={empty}
            onPress={() => send('changes')}>
            <Text>{t('review.v2.composer.changes')}</Text>
          </Button>
        ) : null}
      </View>
      {/* Reserved height: the line appears without moving the sheet's content. */}
      <View className="h-5 flex-row items-center justify-center gap-1.5" testID="composer-sent">
        {sent ? (
          <>
            <Text variant="muted">{t('review.v2.composer.sent')}</Text>
            {onOpenSession ? (
              <>
                <Text variant="muted">·</Text>
                <Text
                  variant="small"
                  className="leading-5"
                  accessibilityRole="link"
                  onPress={() => {
                    haptics.tap();
                    onOpenSession();
                  }}>
                  {t('review.v2.composer.openSession')}
                </Text>
              </>
            ) : null}
          </>
        ) : null}
      </View>
    </View>
  );
}
