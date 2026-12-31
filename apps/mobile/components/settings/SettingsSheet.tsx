/**
 * The Settings sheet — `/projects/[id]/account`, opened from the project
 * drawer's avatar.
 *
 * The project stack presents the `account` route as a native page sheet
 * (`presentation: 'modal'`: on iOS a pageSheet, rounded top, the page behind
 * scales down; on Android it slides up over the page). A push after a modal
 * in the same native stack lands BEHIND the sheet on iOS, so the sheet has
 * its own stack inside (`app/projects/[id]/account/_layout.tsx`), and every
 * page opened from Settings pushes there:
 *
 *   index             Settings (AccountPage), × close at the left
 *   page?pageId=…     Workspace settings and its sub-pages (Schedules, …)
 *   sounds · notifications · language · account-deletion
 *   billing           Billing, from Workspace settings › Management
 *
 * The root routes `/(settings)/*` and `/billing` stay for every other entry
 * point; the sheet's routes render the same screens.
 *
 * Close: the × (index only), swipe down (iOS), Android back from the first
 * page (`androidBackMove` → `sheet-back`). The sheet closes on its own when
 * the project opens a session while it is up (a notification): the page
 * under it then shows that session.
 */
import * as React from 'react';
import { Platform, View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { StackActions, useIsFocused, useNavigation } from 'expo-router/react-navigation';
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import { useColorScheme } from 'nativewind';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaInsetsContext, useSafeAreaInsets } from 'react-native-safe-area-context';

import { PageBody } from '@/components/kortix/page-body';
import { NativeSheetScreenInsets } from '@/components/kortix/native-sheet';
import { SettingsHeader } from '@/components/kortix/settings-list';
import { PROJECT_HOME_ROUTE, useProjectRoute } from '@/components/session/ProjectRoutes';
import { AccountPage } from '@/components/settings/AccountPage';
import {
  SettingsSheetContext,
  useSettingsSheetPush,
  type AccountSettingsPage,
} from '@/components/settings/settings-sheet-context';
import { useLanguage } from '@/contexts';
import { haptics } from '@/lib/haptics';
import { useProject } from '@/lib/projects/hooks';
import { isSubPageId, openRoutes, subPageOpenMove, type SubPageId } from '@/lib/session/project-stack';
import { useStackMotion } from '@/lib/ui/reduce-motion';
import { THEME } from '@/lib/utils/theme';

/** `app/projects/[id]/account/_layout.tsx` — the sheet and its stack. */
export function SettingsSheetLayout() {
  const { projectId, viewKey } = useProjectRoute();
  const { t } = useLanguage();
  const stackMotion = useStackMotion();
  const { colorScheme } = useColorScheme();
  // The project stack's screen of the sheet (a layout's navigation is its
  // parent's): goBack removes the whole sheet.
  const navigation = useNavigation();

  const closingRef = React.useRef(false);
  const close = React.useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    const state = navigation.getState?.();
    const routes = state && openRoutes(state);
    if (!routes || routes.length > 1) navigation.goBack();
    else navigation.dispatch(StackActions.replace(PROJECT_HOME_ROUTE));
  }, [navigation]);

  // A session opened while the sheet is up (a notification): close the
  // sheet; the page under it shows the session (home pushes the view, a
  // covering route replaces itself with it, an open view swaps its content).
  // Android builds the sheet ahead of its tap (`preloadRoute`): what is
  // open counts from the moment the sheet shows, not from its mount.
  const isFocused = useIsFocused();
  const viewKeyAtOpen = React.useRef<{ key: string | null } | null>(null);
  React.useEffect(() => {
    if (!viewKeyAtOpen.current) {
      if (isFocused) viewKeyAtOpen.current = { key: viewKey };
      return;
    }
    if (viewKey !== viewKeyAtOpen.current.key) close();
  }, [viewKey, isFocused, close]);

  // An iOS page sheet starts below the status bar: its pages take no top
  // inset. Android shows the sheet full screen, so the insets stay. A sheet
  // opened from a page here still sizes itself from the screen's insets
  // (`NativeSheetScreenInsets`), not this top 0.
  const insets = useSafeAreaInsets();
  const sheetInsets = React.useMemo(
    () => (Platform.OS === 'ios' ? { ...insets, top: 0 } : insets),
    [insets]
  );

  const value = React.useMemo(() => ({ projectId, close }), [projectId, close]);
  const frame = (
    <View className="flex-1 bg-background">
      <SettingsHeader title={t('account.title', 'Settings')} onClose={close} />
    </View>
  );
  const backgroundColor = colorScheme === 'dark' ? THEME.dark.background : THEME.light.background;

  return (
    <SettingsSheetContext.Provider value={value}>
      <NativeSheetScreenInsets.Provider value={insets}>
      <SafeAreaInsetsContext.Provider value={sheetInsets}>
        {/* The sheet is a native modal: it draws above the app root, where the
            root BottomSheetModalProvider portals its sheets. Its own provider
            puts every sheet opened from a Settings page (Edit profile, a
            trigger, a secret, a connector) inside the modal, above the page.
            The gesture root makes their pans work in the modal's own view. */}
        <GestureHandlerRootView style={{ flex: 1 }}>
          <PageBody frame={frame}>
          <BottomSheetModalProvider>
            <Stack
              screenOptions={{
                ...stackMotion,
                headerShown: false,
                gestureEnabled: true,
                fullScreenGestureEnabled: true,
                contentStyle: { backgroundColor },
              }}>
              <Stack.Screen name="index" />
              <Stack.Screen name="page" />
              <Stack.Screen name="billing" />
              <Stack.Screen
                name="sounds"
                options={{
                  headerShown: true,
                  header: () => <SettingsHeader title={t('account.sounds', 'Sounds')} />,
                }}
              />
              <Stack.Screen
                name="notifications"
                options={{
                  headerShown: true,
                  header: () => (
                    <SettingsHeader title={t('notifications.title', 'Notifications')} />
                  ),
                }}
              />
              <Stack.Screen
                name="language"
                options={{
                  headerShown: true,
                  header: () => <SettingsHeader title={t('language.title')} />,
                }}
              />
              <Stack.Screen
                name="account-deletion"
                options={{
                  headerShown: true,
                  header: () => <SettingsHeader title={t('accountDeletion.title')} />,
                }}
              />
            </Stack>
          </BottomSheetModalProvider>
          </PageBody>
        </GestureHandlerRootView>
      </SafeAreaInsetsContext.Provider>
      </NativeSheetScreenInsets.Provider>
    </SettingsSheetContext.Provider>
  );
}

/** `app/projects/[id]/account/index.tsx` — Settings, the sheet's first page. */
export function SettingsSheetHome() {
  const sheet = React.useContext(SettingsSheetContext);
  const push = useSettingsSheetPush();
  const { data: project } = useProject(sheet?.projectId ?? null);

  const openProjectSettings = React.useCallback(
    () => push?.('page', { pageId: 'page:settings' }),
    [push]
  );
  const openPage = React.useCallback((page: AccountSettingsPage) => push?.(page), [push]);

  return (
    <AccountPage
      presentation="project"
      onClose={sheet?.close}
      projectName={project?.name}
      onOpenProjectSettings={openProjectSettings}
      onOpenPage={openPage}
    />
  );
}

/**
 * `app/projects/[id]/account/page.tsx` — Workspace settings and its
 * sub-pages, inside the sheet. Back pops one level; a further sub-page
 * (Schedules, Secrets, …) pushes in the sheet too.
 */
export function SettingsSheetSubPage() {
  const { renderSubPage } = useProjectRoute();
  const { pageId } = useLocalSearchParams<{ pageId?: string }>();
  const navigation = useNavigation();
  const push = useSettingsSheetPush();
  const sheet = React.useContext(SettingsSheetContext);
  const validPageId = isSubPageId(pageId);
  const leavingRef = React.useRef(false);

  React.useEffect(() => {
    if (validPageId || leavingRef.current) return;
    leavingRef.current = true;
    const state = navigation.getState?.();
    const routes = state && openRoutes(state);
    if (routes && routes.length > 1) navigation.goBack();
    else if (sheet) sheet.close();
    else if (navigation.canGoBack()) navigation.goBack();
  }, [validPageId, navigation, sheet]);

  const goBack = React.useCallback(() => {
    haptics.tap();
    navigation.goBack();
  }, [navigation]);

  const openPage = React.useCallback(
    (next: SubPageId) => {
      const state = navigation.getState();
      const last = state && openRoutes(state).at(-1);
      const lastPageId = (last?.params as { pageId?: string } | undefined)?.pageId ?? null;
      if (subPageOpenMove(last ? { name: last.name, pageId: lastPageId } : null, next) === 'none')
        return;
      push?.('page', { pageId: next });
    },
    [navigation, push]
  );

  if (!isSubPageId(pageId)) return null;
  return <>{renderSubPage(pageId, goBack, openPage)}</>;
}
