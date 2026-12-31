/**
 * Edit profile — a bottom sheet with the profile photo, the display name
 * field, and Save. The Account page opens it from its profile tile row.
 *
 * `ref.open()` resets the field to the saved name, so a cancelled edit never
 * comes back the next time the sheet opens.
 */

import * as React from 'react';
import { Pressable, View } from 'react-native';
import type { BottomSheetModal } from '@gorhom/bottom-sheet';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/text';
import { KortixLoader } from '@/components/kortix/kortix-loader';
import { KortixBottomSheetModal, useSheetSurface, type SheetRef } from '@/components/kortix/sheet';
import { SheetScrollView } from '@/components/kortix/sheet-parts';
import { SheetTextInput } from '@/components/kortix/SheetInput';
import { ProfilePicture } from '@/components/settings/ProfilePicture';
import { useLanguage } from '@/contexts';
import { PROFILE_NAME_MAX_LENGTH } from '@/hooks/useProfileEditor';
import { CameraIcon as Camera } from '@/lib/icons';

export interface EditProfileSheetProps {
  /** The saved display name. */
  name: string;
  saving: boolean;
  /** Resolves `true` when the name saved; the sheet then closes. */
  onSave: (name: string) => Promise<boolean>;
  /** The saved photo URL, empty when there is none. */
  avatarUrl: string;
  /** Seeds the fallback colour, as on the Settings row: it must not change while the name is typed. */
  email?: string | null;
  /** A photo upload is in flight. */
  uploading: boolean;
  /** Opens the system photo picker and uploads the chosen photo. */
  onChangePhoto: () => void;
}

export const EditProfileSheet = React.forwardRef<SheetRef, EditProfileSheetProps>(
  function EditProfileSheet({ name, saving, onSave, avatarUrl, email, uploading, onChangePhoto }, ref) {
    const { t } = useLanguage();
    const insets = useSafeAreaInsets();
    const modalRef = React.useRef<BottomSheetModal>(null);
    const [draft, setDraft] = React.useState(name);

    React.useImperativeHandle(
      ref,
      () => ({
        open: () => {
          setDraft(name);
          modalRef.current?.present();
        },
        close: () => modalRef.current?.dismiss(),
      }),
      [name]
    );

    const trimmed = draft.trim();
    const canSave = !saving && trimmed.length > 0 && trimmed !== name.trim();

    const save = async () => {
      if (!canSave) return;
      if (await onSave(trimmed)) modalRef.current?.dismiss();
    };

    return (
      <KortixBottomSheetModal
        ref={modalRef}
        title={t('nameEdit.title', 'Edit profile')}
        enableDynamicSizing
        enablePanDownToClose
        keyboardBehavior="interactive"
        keyboardBlurBehavior="restore">
        <SheetScrollView
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: 4,
            paddingBottom: Math.max(insets.bottom, 16) + 8,
            gap: 16,
          }}>
          <ProfilePhoto name={draft || name} avatarUrl={avatarUrl} email={email} uploading={uploading} onPress={onChangePhoto} />
          <SheetTextInput
            value={draft}
            onChangeText={setDraft}
            placeholder={t('nameEdit.yourNamePlaceholder', 'Your name')}
            autoCapitalize="words"
            autoCorrect={false}
            maxLength={PROFILE_NAME_MAX_LENGTH}
            editable={!saving}
            returnKeyType="done"
            onSubmitEditing={() => void save()}
            accessibilityLabel={t('nameEdit.displayName', 'Display name')}
          />
          <Button size="lg" className="rounded-full" disabled={!canSave} onPress={() => void save()}>
            <Text>{saving ? t('nameEdit.saving', 'Saving…') : t('common.save', 'Save')}</Text>
          </Button>
        </SheetScrollView>
      </KortixBottomSheetModal>
    );
  }
);

/**
 * The tappable profile photo at the top of the sheet: an 80pt `ProfilePicture`
 * with a camera badge, tap → the system photo picker (moved from the Account
 * page's old photo header, Jay, 2026-09-23).
 */
function ProfilePhoto({
  name,
  avatarUrl,
  email,
  uploading,
  onPress,
}: {
  name: string;
  avatarUrl: string;
  email?: string | null;
  uploading: boolean;
  onPress: () => void;
}) {
  const { t } = useLanguage();
  // The badge's ring matches the sheet surface (`--popover`), not the page's
  // `--background` — the two tokens diverge in dark mode (rule 7, CLAUDE.md
  // Color: map by rendered appearance, not by name).
  // On the iOS 26 glass sheet there is no surface colour: the badge drops its ring.
  const sheetBg = useSheetSurface();
  return (
    <View className="items-center">
      <Pressable
        onPress={onPress}
        disabled={uploading}
        accessibilityRole="button"
        accessibilityLabel={t('profile.changePhoto', 'Change profile photo')}
        hitSlop={8}
        className="active:opacity-80">
        <ProfilePicture imageUrl={avatarUrl} size={20} fallbackText={name} email={email} />
        {uploading ? (
          <View className="absolute inset-0 items-center justify-center rounded-full bg-background/60">
            <KortixLoader size="small" />
          </View>
        ) : null}
        {/* The ring in the sheet colour cuts the badge out of the photo edge. */}
        <View
          className="absolute -bottom-0.5 -right-0.5 size-7 items-center justify-center rounded-full border-2 bg-secondary"
          style={sheetBg ? { borderColor: sheetBg } : { borderWidth: 0 }}>
          <Icon as={Camera} size={14} className="text-foreground" />
        </View>
      </Pressable>
    </View>
  );
}
