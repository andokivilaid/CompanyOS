/**
 * The two small sheets the review sheet pushes for Review v2 (web: the risk
 * chip's menu and the Dismiss popover). Native bottom sheets on both
 * platforms: the system sheet on iOS, gorhom on Android (Jay: match the
 * behaviour, not web's look).
 *
 * - `RiskLevelSheet`: Low · Medium · High as picker rows, a check on the
 *   level in effect. A pick closes the sheet and applies at once; the caller
 *   rolls the chip back on a refusal.
 * - `DismissReasonSheet`: "Why didn't this need you?", the four reasons
 *   (picking one again clears it), an optional note, then Dismiss. Dismiss
 *   with no reason dismisses without one.
 */
import * as React from 'react';
import { View, useWindowDimensions } from 'react-native';
import { useTranslation } from 'react-i18next';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { KortixBottomSheetModal, useCloseThen, useSheetHandle, type SheetRef } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { SettingsGroup, SettingsRow } from '@/components/kortix/settings-list';
import { RiskSignal } from '@/components/review/RiskSignal';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { haptics } from '@/lib/haptics';
import { riskLevelKey } from '@/lib/review/review-risk';
import {
  DISMISS_REASONS,
  SETTABLE_RISKS,
  dismissInput,
  type DismissReason,
  type SettableRisk,
} from '@/lib/review/review-v2';

const SHEET_CONTENT = { paddingHorizontal: 16, paddingTop: 4, gap: 16 } as const;

export const RiskLevelSheet = React.forwardRef<
  SheetRef,
  {
    /** The level in effect now (the override, else the rating). */
    level: string;
    /** "Set by …" under the rows when a person set it. */
    setByName?: string | null;
    onPick: (level: SettableRisk) => void;
  }
>(({ level, setByName, onPick }, ref) => {
  const modalRef = useSheetHandle(ref);
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  return (
    <KortixBottomSheetModal
      ref={modalRef}
      title={t('review.v2.risk.title')}
      stackBehavior="push"
      enableDynamicSizing
      maxDynamicContentSize={Math.floor(height * 0.6)}
      enablePanDownToClose>
      <SheetScrollView
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ ...SHEET_CONTENT, paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
        <SettingsGroup>
          {SETTABLE_RISKS.map((risk) => (
            <SettingsRow
              key={risk}
              leading={<RiskSignal risk={risk} pending />}
              label={t(riskLevelKey(risk))}
              checked={risk === level}
              right={null}
              onPress={() => {
                haptics.selection();
                modalRef.current?.dismiss();
                if (risk !== level) onPick(risk);
              }}
            />
          ))}
        </SettingsGroup>
        {setByName ? (
          <Text variant="muted" className="px-2">
            {t('review.v2.risk.setBy', { name: setByName })}
          </Text>
        ) : null}
      </SheetScrollView>
    </KortixBottomSheetModal>
  );
});
RiskLevelSheet.displayName = 'RiskLevelSheet';

export const DismissReasonSheet = React.forwardRef<
  SheetRef,
  { onDismissChange: (input: { reason?: DismissReason; note?: string } | undefined) => void }
>(({ onDismissChange }, ref) => {
  const modalRef = useSheetHandle(ref);
  const { t } = useTranslation();
  const { height } = useWindowDimensions();
  const insets = useSafeAreaInsets();
  const [reason, setReason] = React.useState<DismissReason | null>(null);
  const [note, setNote] = React.useState('');
  const { deferAfterClose, takeAfterClose } = useCloseThen<{
    input: { reason?: DismissReason; note?: string } | undefined;
  }>();
  const handleDismiss = React.useCallback(() => {
    setReason(null);
    setNote('');
    const pending = takeAfterClose();
    if (pending) onDismissChange(pending.input);
  }, [takeAfterClose, onDismissChange]);
  return (
    <KortixBottomSheetModal
      ref={modalRef}
      title={t('review.v2.dismiss.title')}
      stackBehavior="push"
      enableDynamicSizing
      maxDynamicContentSize={Math.floor(height * 0.85)}
      enablePanDownToClose
      keyboardBehavior="interactive"
      keyboardBlurBehavior="restore"
      onDismiss={handleDismiss}>
      <SheetScrollView
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{ ...SHEET_CONTENT, paddingBottom: Math.max(insets.bottom, 16) + 8 }}>
        <SettingsGroup>
          {DISMISS_REASONS.map((key) => (
            <SettingsRow
              key={key}
              label={t(`review.v2.dismiss.reason.${key}`)}
              checked={reason === key}
              right={null}
              onPress={() => {
                haptics.selection();
                setReason((current) => (current === key ? null : key));
              }}
            />
          ))}
        </SettingsGroup>
        <SheetTextInput
          value={note}
          onChangeText={setNote}
          placeholder={t('review.v2.dismiss.note')}
          accessibilityLabel={t('review.v2.dismiss.note')}
          maxLength={500}
        />
        <View>
          <Button
            size="lg"
            className="rounded-full"
            onPress={() => {
              // Run `onDismissChange` only after this stacked sheet finishes closing.
              deferAfterClose({ input: dismissInput(reason, note) });
              modalRef.current?.dismiss();
            }}>
            <Text>{t('review.v2.dismiss.confirm')}</Text>
          </Button>
        </View>
      </SheetScrollView>
    </KortixBottomSheetModal>
  );
});
DismissReasonSheet.displayName = 'DismissReasonSheet';
