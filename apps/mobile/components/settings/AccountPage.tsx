/**
 * Account page — the app's one settings page (COR-120: "less is more").
 *
 * One entry point: the project sidebar's avatar (`presentation="project"`,
 * route `/projects/[id]/account`), the first page of the Settings sheet
 * (SettingsSheet): a × close circle at the left and the title centred. No
 * hamburger, no Go back.
 *
 * Top to bottom, untitled cards: profile tile (photo; name over email, the
 * one two-line row; opens EditProfileSheet), Workspace settings (the
 * workspace name as its value), preferences, help, Sign out (a red row in its
 * own card), the version footer, and a quiet "Delete account" link.
 * Appearance and Language are `SettingsSelectRow`s: the value opens the
 * platform's own dropdown, not a dialog or a page. Layout rules:
 * apps/mobile/design.md → Account page and account screens.
 */

import * as React from 'react';
import { Pressable, View } from 'react-native';
import { useRouter } from 'expo-router';
import {
  BellIcon as Bell,
  BookOpenIcon as BookOpen,
  BuildingsIcon as Buildings,
  CaretRightIcon as ChevronRight,
  GlobeIcon as Globe,
  LifebuoyIcon as LifeBuoy,
  ReduceMotionIcon as Motion,
  SignOutIcon as LogOut,
  SpeakerHighIcon as Volume2,
  SquaresFourIcon as SquaresFour,
} from '@/lib/icons';

import Constants from 'expo-constants';
import { useColorScheme } from 'nativewind';
import { Icon } from '@/components/ui/icon';
import { Switch } from '@/components/kortix/switch';
import { PendingConfirmDialog } from '@/components/kortix/pending-confirm-dialog';
import { Text } from '@/components/ui/text';
import { KortixLogo } from '@/components/kortix/KortixLogo';
import * as SettingsList from '@/components/kortix/settings-list';
import {
  AppearanceRow,
  SettingsGroup,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsSelectRow,
} from '@/components/kortix/settings-list';
import { NATIVE_SELECT_AVAILABLE } from '@/components/kortix/native-select';
import type { SheetRef } from '@/components/kortix/sheet';
import { EditProfileSheet } from '@/components/settings/EditProfileSheet';
import { ProfilePicture } from '@/components/settings/ProfilePicture';
import { KORTIX_WEB_URL } from '@/lib/kortix-web';
import { useAuthContext, useLanguage } from '@/contexts';
import { useAccountDeletionStatus } from '@/hooks/useAccountDeletion';
import { useProfileEditor } from '@/hooks/useProfileEditor';
import { haptics } from '@/lib/haptics';
import { openLink } from '@/lib/utils/open-link';
import { LANGUAGE_PICKER_ENABLED } from '@/lib/utils/locale-config';
import { useGenuiStore } from '@/stores/genui-store';
import { useMotionStore } from '@/stores/motion-store';
import type { AccountSettingsPage } from '@/components/settings/settings-sheet-context';

export interface AccountPageProps {
  /** `project`: the first page of the project's Settings sheet. */
  presentation: 'project';
  /** Close the Settings sheet (the header's × circle). */
  onClose?: () => void;
  /** The open project's name: the Workspace settings row's value. */
  projectName?: string;
  /**
   * Open one of Settings' own pages inside the sheet. Without it the root
   * `/(settings)/<page>` route opens.
   */
  onOpenPage?: (page: AccountSettingsPage) => void;
  /**
   * `project` only: open the project Settings page (`page:settings`) — the
   * same navigation the project drawer's gear button uses
   * (`ProjectScreen.openProjectSettings`).
   */
  onOpenProjectSettings?: () => void;
}

export function AccountPage({
  presentation,
  onClose,
  projectName,
  onOpenPage,
  onOpenProjectSettings,
}: AccountPageProps) {
  const isProject = presentation === 'project';
  const { user, signOut, isSigningOut } = useAuthContext();
  const { t, currentLanguage, availableLanguages, setLanguage } = useLanguage();
  const router = useRouter();

  const profile = useProfileEditor();
  const editProfileRef = React.useRef<SheetRef>(null);

  // Rich answers: render generative UI blocks as UI, or as their markdown.
  const genuiEnabled = useGenuiStore((s) => s.enabled);
  const setGenuiEnabled = useGenuiStore((s) => s.setEnabled);

  const reduceAnimation = useMotionStore((s) => s.reduceAnimation);
  const setReduceAnimation = useMotionStore((s) => s.setReduceAnimation);

  const { data: deletionStatus } = useAccountDeletionStatus({ enabled: !!user });
  // Hidden when the backend endpoint is unsupported (web parity).
  const accountDeletionSupported = deletionStatus?.supported ?? true;

  const languageName = availableLanguages.find((l) => l.code === currentLanguage)?.nativeName;
  const title = t('account.title', 'Settings');

  const go = React.useCallback(
    (page: AccountSettingsPage) => {
      haptics.tap();
      if (onOpenPage) onOpenPage(page);
      else router.push(`/(settings)/${page}`);
    },
    [router, onOpenPage]
  );

  // Docs and Support open kortix.com in the in-app browser (`openLink`).
  const openWebPage = React.useCallback((path: string) => {
    haptics.tap();
    void openLink(`${KORTIX_WEB_URL}${path}`).catch(() => {});
  }, []);

  const openEditProfile = React.useCallback(() => {
    haptics.tap();
    editProfileRef.current?.open();
  }, []);

  const openProjectSettings = React.useCallback(() => {
    haptics.tap();
    onOpenProjectSettings?.();
  }, [onOpenProjectSettings]);

  const openDeleteAccount = React.useCallback(
    () => go('account-deletion'),
    [go]
  );

  // Sign out confirms in `PendingConfirmDialog`: the native alert on iOS, an
  // AlertDialog on Android that stays open while signing out. A failure shows
  // the confirm again with the error, instead of a second alert.
  const [signOutOpen, setSignOutOpen] = React.useState(false);
  const [signOutFailed, setSignOutFailed] = React.useState(false);

  const openSignOut = React.useCallback(() => {
    if (isSigningOut) return;
    haptics.warning();
    setSignOutFailed(false);
    setSignOutOpen(true);
  }, [isSigningOut]);

  const confirmSignOut = React.useCallback(async () => {
    haptics.medium();
    setSignOutFailed(false);
    const result = await signOut();
    if (result?.success) {
      haptics.success();
      setSignOutOpen(false);
      router.replace('/');
    } else {
      haptics.warning();
      setSignOutFailed(true);
    }
  }, [router, signOut]);

  return (
    <View className="flex-1 bg-background">
      <SettingsHeader title={title} onClose={onClose} />
      <SettingsPage>
        {/* Profile tile: photo, name over email — opens EditProfileSheet. */}
        <SettingsGroup>
          <ProfileTile
            avatarUrl={profile.avatarUrl}
            name={profile.displayName}
            email={profile.email}
            hint={t('account.editProfile', 'Edit profile')}
            onPress={openEditProfile}
          />
        </SettingsGroup>

        {isProject && projectName ? (
          <SettingsGroup>
            <SettingsRow
              icon={Buildings}
              label={t('workspace.settings', 'Workspace settings')}
              value={projectName}
              onPress={openProjectSettings}
            />
          </SettingsGroup>
        ) : null}

        {/* No group titles (Jay, 2026-12-08): the cards and the gaps between
            them are the grouping. */}
        <SettingsGroup>
          <AppearanceRow />
          {SettingsList.AccentTintRow ? <SettingsList.AccentTintRow /> : null}
          <SettingsRow icon={Volume2} label={t('account.sounds', 'Sounds')} onPress={() => go('sounds')} />
          <SettingsRow
            icon={SquaresFour}
            label={t('account.richAnswers', 'Rich answers')}
            right={
              <Switch
                checked={genuiEnabled}
                onCheckedChange={setGenuiEnabled}
                accessibilityLabel={t('account.richAnswers', 'Rich answers')}
              />
            }
          />
          <SettingsRow
            icon={Motion}
            label={t('account.reduceAnimation', 'Reduce animation')}
            right={
              <Switch
                checked={reduceAnimation}
                onCheckedChange={setReduceAnimation}
                accessibilityLabel={t('account.reduceAnimation', 'Reduce animation')}
              />
            }
          />
          <SettingsRow
            icon={Bell}
            label={t('notifications.title', 'Notifications')}
            onPress={() => go('notifications')}
          />
          {LANGUAGE_PICKER_ENABLED && NATIVE_SELECT_AVAILABLE && availableLanguages.length > 0 ? (
            <SettingsSelectRow
              icon={Globe}
              label={t('settings.language', 'Language')}
              value={currentLanguage}
              options={availableLanguages.map((l) => ({ value: l.code, label: l.nativeName }))}
              onChange={(code) => void setLanguage(code)}
            />
          ) : LANGUAGE_PICKER_ENABLED ? (
            // No `ExpoUI` in this binary: the Language page lists them.
            <SettingsRow
              icon={Globe}
              label={t('settings.language', 'Language')}
              value={languageName}
              onPress={() => go('language')}
            />
          ) : null}
        </SettingsGroup>

        <SettingsGroup>
          <SettingsRow icon={BookOpen} label={t('account.docs', 'Docs')} external onPress={() => openWebPage('/docs')} />
          <SettingsRow
            icon={LifeBuoy}
            label={t('account.support', 'Support')}
            external
            onPress={() => openWebPage('/support')}
          />
        </SettingsGroup>

        {!!user && (
          <SettingsGroup>
            <SettingsRow
              icon={LogOut}
              label={t('auth.signOut', 'Sign out')}
              destructive
              right={null}
              onPress={isSigningOut ? undefined : openSignOut}
            />
          </SettingsGroup>
        )}

        <AppVersionFooter />

        {!!user && accountDeletionSupported && (
          <DeleteAccountLink
            scheduled={!!deletionStatus?.has_pending_deletion}
            onPress={openDeleteAccount}
          />
        )}
      </SettingsPage>

      <EditProfileSheet
        ref={editProfileRef}
        name={profile.displayName}
        saving={profile.isSavingName}
        onSave={profile.saveName}
        avatarUrl={profile.avatarUrl}
        email={profile.email}
        uploading={profile.isUploadingPhoto}
        onChangePhoto={profile.changePhoto}
      />

      <PendingConfirmDialog
        open={signOutOpen}
        onOpenChange={setSignOutOpen}
        pending={isSigningOut}
        title={t('auth.signOutConfirm')}
        description={
          signOutFailed
            ? t('auth.signOutFailed', 'Unable to sign out. Check your connection and try again.')
            : undefined
        }
        descriptionError={signOutFailed}
        confirmLabel={t('auth.signOut', 'Sign out')}
        cancelLabel={t('common.cancel')}
        confirmVariant="destructive"
        onConfirm={() => void confirmSignOut()}
      />
    </View>
  );
}

/**
 * The profile tile: 46pt photo, the display name (18pt, one line) over the
 * email (15pt muted, one line), and the row chevron (14pt). The one settings
 * row with a second line (design.md §1 Row). It is alone in its
 * `SettingsGroup`, so it is its own card (76pt tall), with the rows' 22pt
 * leading and 20pt trailing insets.
 */
function ProfileTile({
  avatarUrl,
  name,
  email,
  hint,
  onPress,
}: {
  avatarUrl?: string | null;
  name: string;
  email: string;
  hint: string;
  onPress: () => void;
}) {
  return (
    <Pressable
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={email ? `${name}, ${email}` : name}
      accessibilityHint={hint}
      className="active:bg-accent">
      <View className="flex-row items-center py-3" style={{ minHeight: 76, paddingLeft: 22, paddingRight: 20 }}>
        <View className="mr-4">
          <ProfilePicture imageUrl={avatarUrl} size={11.5} fallbackText={name} email={email} />
        </View>
        <View className="min-w-0 flex-1">
          <Text variant="large" numberOfLines={1}>
            {name}
          </Text>
          {email ? (
            <Text variant="muted" numberOfLines={1}>
              {email}
            </Text>
          ) : null}
        </View>
        <View className="ml-2.5">
          <Icon as={ChevronRight} size={16} className="text-muted-foreground" />
        </View>
      </View>
    </Pressable>
  );
}

/**
 * Quiet centred text link, below the version footer: opens account deletion.
 * Reads "Deletion scheduled" once a deletion is pending. `minHeight: 44`
 * keeps the tap target at the HIG minimum despite the small, quiet label.
 */
function DeleteAccountLink({ scheduled, onPress }: { scheduled: boolean; onPress: () => void }) {
  const { t } = useLanguage();
  const label = scheduled
    ? t('accountDeletion.deletionScheduled', 'Deletion scheduled')
    : t('accountDeletion.deleteAccount', 'Delete account');
  return (
    <Pressable
      onPress={() => {
        haptics.tap();
        onPress();
      }}
      accessibilityRole="button"
      accessibilityLabel={label}
      className="items-center justify-center active:opacity-70"
      style={{ minHeight: 44 }}>
      <Text variant="muted" className="text-center underline">
        {label}
      </Text>
    </Pressable>
  );
}

/**
 * The page's last line, centred (Jay, 2026-09-23): the Kortix logomark and the
 * app version, `v{x.y.z}` from `app.json` `expo.version`
 * (`Constants.expoConfig.version` — the same value in a store build, an OTA
 * update, and Expo Go, unlike `nativeApplicationVersion`, which reports Expo
 * Go's own version there). No version, no text.
 */
function AppVersionFooter() {
  const { colorScheme } = useColorScheme();
  const version = Constants.expoConfig?.version;
  return (
    <View
      className="flex-row items-center justify-center gap-2 py-8"
      accessible
      accessibilityLabel={version ? `Kortix version ${version}` : 'Kortix'}>
      <KortixLogo variant="logomark" size={14} color={colorScheme === 'dark' ? 'dark' : 'light'} className="opacity-50" />
      {version ? <Text variant="muted">v{version}</Text> : null}
    </View>
  );
}
