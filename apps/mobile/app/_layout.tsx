// Web Crypto before anything can call the SDK (Hermes has no `crypto` global).
import '@/lib/polyfills/web-crypto';
// Then the error hooks, so an error in any module below reports. A side-effect
// import: Metro's inline requires would delay the re-export further down.
import '@/lib/error-reporting';
import '@/global.css';

import { ROOBERT_FONTS } from '@/lib/utils/fonts';
import { NAV_THEME, THEME } from '@/lib/utils/theme';
// Initialises i18n synchronously (English, bundled) before the first render.
import '@/lib/utils/i18n';
import { AuthProvider, useAuthContext } from '@/contexts/AuthContext';
import { LanguageProvider } from '@/contexts/LanguageContext';
import { SandboxProvider } from '@/contexts/SandboxContext';
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
  onlineManager,
  useQueryClient,
} from '@tanstack/react-query';
import { BottomSheetModalProvider } from '@gorhom/bottom-sheet';
import { ThemeProvider } from 'expo-router/react-navigation';
import { PortalHost } from '@rn-primitives/portal';
import { OVERLAY_PORTAL_HOST } from '@/lib/ui/portal-hosts';
import { ToastProvider, useToast } from '@/components/kortix/toast-provider';
import { OfflineBanner } from '@/components/kortix/OfflineBanner';
import { SessionEndedDialog } from '@/components/kortix/SessionEndedDialog';
import { SsoRequiredSignOut } from '@/components/auth/SsoRequiredSignOut';
import { PastedTextSheet } from '@/components/files/PastedTextSheet';
import { PushNotificationsBridge } from '@/components/notifications/PushNotificationsBridge';
import { ShareIntentBridge } from '@/components/share/ShareIntentBridge';
import { reportUnauthorized } from '@/lib/auth/session-expiry-monitor';
import { reportAccessRemedy } from '@/lib/auth/sso-required';
import { authRedirect, mfaChallengeRequired } from '@/lib/auth/mfa';
import { authCallbackSettled, isRepeatedAuthCallback } from '@/lib/auth/callback-repeat';
import { beginAuthCallbackExchange } from '@/lib/auth/oauth-callback-sync';
import { isPasswordRecoveryUrl } from '@/lib/auth/password-recovery';
import { LazyGlobalUpgradeSheet } from '@/components/billing/LazyGlobalUpgradeSheet';
import { useFonts } from 'expo-font';
import { SplashScreen, Stack, usePathname, useRouter, useSegments, type Href } from 'expo-router';
import { StatusBar, setStatusBarStyle } from 'expo-status-bar';
import { NavigationBar } from 'expo-navigation-bar';
import { requireOptionalNativeModule } from 'expo';
import * as SystemUI from 'expo-system-ui';
import * as Linking from 'expo-linking';
import * as WebBrowser from 'expo-web-browser';
import { IN_APP_BROWSER_OPTIONS } from '@/lib/utils/link-target';
import { closeBrowserOnAppOpen } from '@/lib/utils/browser-return';
import { createDeepLinkScope } from '@/lib/auth/deep-link-scope';
import { resolveShareLinkUrl } from '@/lib/share-link';
import React, { useEffect, useState } from 'react';
import { useColorScheme } from 'nativewind';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { KeyboardProvider } from 'react-native-keyboard-controller';
import { Platform, LogBox, AppState, Appearance, StatusBar as RNStatusBar, View } from 'react-native';
import { configureReanimatedLogger, ReanimatedLogLevel } from 'react-native-reanimated';
import { supabase } from '@/api/supabase';
import { log } from '@/lib/logger';
import { analytics } from '@/lib/analytics';
import { useThemeStore } from '@/stores/theme-store';
import { useBootStore } from '@/stores/boot-store';
import { shouldHideSplash, splashSafetyTimeoutMs } from '@/lib/boot/splash-gate';
import { LaunchUpdateScreen } from '@/components/updates/LaunchUpdateScreen';
import { OtaUpdateManager } from '@/components/updates/OtaUpdateManager';
import { PlayUpdatePrompt } from '@/components/updates/PlayUpdatePrompt';
import { UpdateRequiredGate } from '@/components/updates/UpdateRequiredGate';
import { isNetworkFailure } from '@/lib/network/probe-policy';
import { recheckOnlineStatus, subscribeOnlineStatus } from '@/lib/network/use-online-status';
import { applyPersistedQueryDefaults } from '@/lib/query/persisted-queries';
import { queryCachePersistence } from '@/lib/query/query-cache';
import { bindSavedCopies } from '@/lib/session/saved-copy-registry';
import { installHapticsGate } from '@/lib/haptics';
import { installLoopbackRewrite } from '@/lib/utils/loopback-xhr';
import { resolveLocalUrl } from '@/lib/utils/resolve-local-url';
import Constants from 'expo-constants';
import { createKortix } from '@kortix/sdk';
import EventSource from 'react-native-sse';
import { createSseTransport } from '@/lib/session/sse-transport';
import { API_URL, kortixGetToken } from '@/api/config';
import {
  clearWebRegistrationHandoff,
  consumeAuthCallbackPkce,
  grantWebRegistrationHandoff,
} from '@/lib/auth/callback-state';
import { ReduceMotionRoot, useStackMotion } from '@/lib/ui/reduce-motion';
import { exchangeMobileHandoff, readMobileHandoffCode } from '@/lib/auth/mobile-handoff';
import {
  isMobileAuthCallbackUrl,
  isMobileRegistrationHandoffUrl,
} from '@/lib/auth/web-registration-handoff';

// Patch expo-haptics globally so every Haptics.* call across the app respects
// the user's "Haptic Feedback" toggle in Settings → Sounds.
installHapticsGate();

// Dev only: URLs the local API hands back (attachment upload targets) point at
// 127.0.0.1, which on a phone is the phone. Open them on the dev host instead.
if (__DEV__ && Platform.OS !== 'web' && typeof XMLHttpRequest === 'function') {
  installLoopbackRewrite(XMLHttpRequest, resolveLocalUrl);
}

// The app's one @kortix/sdk client, created at startup before any screen
// mounts. `backendUrl`/`getToken` reuse mobile's env resolution and Supabase
// token source (api/config.ts). Screens call the SDK's standalone functions,
// which read this same process-wide config.
createKortix({
  backendUrl: API_URL,
  getToken: kortixGetToken,
  clientVersion: Constants.expoConfig?.version ? `mobile/${Constants.expoConfig.version}` : undefined,
  // The live session stream arrives over `react-native-sse` (an XHR wire); the
  // SDK keeps reconnect, resume and the reducer (lib/session/sse-transport.ts).
  eventStreamTransport: createSseTransport({ EventSource, onUnauthorized: reportUnauthorized }),
  onError: (error, context) => {
    log.error('❌ [kortix-sdk] request failed:', error, context);
    // A 401 may mean the login ended: the monitor checks once (COR-144).
    if ((error as { status?: unknown } | null)?.status === 401) reportUnauthorized();
    // No HTTP status: the server was not reached. Probe now instead of waiting
    // for the next 60 s probe, so the offline banner shows in seconds.
    if (isNetworkFailure(error)) recheckOnlineStatus();
  },
  // 403 `sso_required` from an SDK REST call: `SsoRequiredSignOut` signs out (KRTX-1716).
  onAccessRemedy: reportAccessRemedy,
});

// React Query has no DOM in React Native: without these listeners every query
// counts as focused and online forever. Focus follows the app being in the
// foreground; online follows the reachability probe the offline banner shows.
focusManager.setEventListener((handleFocus) => {
  const subscription = AppState.addEventListener('change', (state) => {
    handleFocus(state === 'active');
  });
  return () => subscription.remove();
});
onlineManager.setEventListener((setOnline) => subscribeOnlineStatus(setOnline));

LogBox.ignoreLogs(['A props object containing a "key" prop is being spread into JSX']);

configureReanimatedLogger({
  level: ReanimatedLogLevel.warn,
  strict: false,
});

SplashScreen.preventAutoHideAsync().catch(() => {});

/**
 * Hide the native splash. Always invokes `SplashScreen.hideAsync()` even when
 * `boot.splashHidden` is already true (`hideAsync()` no-ops if already hidden)
 * so Android recovering from Activity recreation over a live JS runtime lifts
 * the recreated Activity's splash instead of deadlocking.
 */
function hideSplash() {
  const boot = useBootStore.getState();
  if (!boot.splashHidden) boot.markSplashHidden();
  SplashScreen.hideAsync().catch(() => {});
}

/**
 * Hides the native splash view without marking `useBootStore.splashHidden`.
 * Used by `LaunchUpdateScreen` so the launch OTA screen covers the app without
 * prematurely triggering `PlayUpdatePrompt` or `UpdateRequiredGate` mid-OTA.
 */
function hideNativeSplashOnly() {
  SplashScreen.hideAsync().catch(() => {});
}

type ExpoNavigationBarNativeModule = {
  setStyle: (style: 'light' | 'dark') => Promise<void>;
};

const nativeNavigationBar =
  Platform.OS === 'android'
    ? requireOptionalNativeModule<ExpoNavigationBarNativeModule>('ExpoNavigationBar')
    : null;

/**
 * Apply Android navigation bar icon contrast, bypassing `expo-navigation-bar`'s
 * `currentValues.style` JS cache. If an initial call races Activity attach and
 * rejects silently, the cached value makes retries and AppState resumes no-ops,
 * leaving 3-button nav icons stuck white-on-white.
 */
function setAndroidNavigationBarStyle(style: 'light' | 'dark') {
  if (nativeNavigationBar?.setStyle) {
    nativeNavigationBar.setStyle(style).catch(() => {});
    return;
  }
  NavigationBar.setStyle(style);
}

const ROOT_STACK_SCREEN_OPTIONS = {
  headerShown: false,
  gestureEnabled: true,
  freezeOnBlur: true,
} as const;

export { ErrorBoundary } from '@/lib/error-reporting/boundary';

function decodeAuthErrorDescription(raw: string): string {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw.replace(/\+/g, ' ');
  }
}

function isLegacyResetPasswordUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'kortix:' &&
      ((parsed.hostname === 'auth' && parsed.pathname === '/reset-password') ||
        (parsed.hostname === '' && parsed.pathname === '/auth/reset-password'))
    );
  } catch {
    return false;
  }
}

export default function RootLayout() {
  const { colorScheme } = useColorScheme();

  const [queryClient] = useState(() => {
    const client = new QueryClient({
      defaultOptions: {
        queries: {
          retry: 2,
          staleTime: 5 * 60 * 1000,
          refetchOnWindowFocus: false,
        },
      },
    });
    // Before any restore: a restored list takes its gc time from these
    // defaults, and must live until its screen mounts (lib/query).
    applyPersistedQueryDefaults(client);
    return client;
  });

  const [fontsLoaded, fontError] = useFonts(ROOBERT_FONTS);

  useEffect(() => {
    // Restore the persisted theme in parallel with font loading.
    // Zustand `persist` stores hydrate automatically on module import.
    void useThemeStore.getState().initialize();
  }, []);

  useEffect(() => {
    const activeScheme = colorScheme === 'dark' ? 'dark' : 'light';
    SystemUI.setBackgroundColorAsync(THEME[activeScheme].background).catch(() => {});
  }, [colorScheme]);

  // The splash stays until the start route resolves (`SplashGate`); this is
  // the safety net that hides it whatever is still loading (KRTX-244).
  const splashTimedOut = useBootStore((s) => s.timedOut);
  // While the splash covers boot, the start route's destination replaces it
  // with no push animation: the splash fades straight onto the first screen,
  // never onto a screen still sliding in (KRTX-244). Default push after.
  const splashHidden = useBootStore((s) => s.splashHidden);
  const bootAnimation = splashHidden ? undefined : ('none' as const);
  useEffect(() => {
    const timer = setTimeout(
      () => useBootStore.getState().timeOut(),
      splashSafetyTimeoutMs(Platform.OS)
    );
    return () => clearTimeout(timer);
  }, []);
  useEffect(() => {
    // Also covers fonts that never load: `SplashGate` gates on `fontsReady` until timeout.
    if (splashTimedOut) hideSplash();
  }, [splashTimedOut]);
  useEffect(() => {
    // Android can recreate MainActivity over a live JS runtime (returning from
    // an external browser, memory reclaim, config change). The new Activity
    // attaches a fresh native SplashScreen while `splashHidden` is already true
    // in JS; re-issuing `hideAsync()` on mount and foreground resume lifts it.
    if (useBootStore.getState().splashHidden) {
      SplashScreen.hideAsync().catch(() => {});
    }
    const sub = AppState.addEventListener('change', (state) => {
      if (state === 'active' && useBootStore.getState().splashHidden) {
        SplashScreen.hideAsync().catch(() => {});
      }
    });
    return () => sub.remove();
  }, []);

  // Keep the status bar visible with icons that contrast with the theme.
  // - iOS resets the bar appearance on suspend/resume, and the declarative
  //   <StatusBar/> only re-applies when the React tree updates.
  // - Android: KeyboardProvider replaces React Native's StatusBarManager with
  //   react-native-keyboard-controller's compat module, which silently drops
  //   setStyle/setHidden while `currentActivity` is null. A call that races
  //   the activity attach is lost, the icons keep Expo Go's previous colour
  //   (white on our light header) and the bar reads as empty on some phones.
  //   Re-applying shortly after mount lands once the activity exists.
  const activeColorScheme = colorScheme ?? 'light';
  const themePreference = useThemeStore((s) => s.preference);
  const useSystemStatusBarIOS = Platform.OS === 'ios' && themePreference === 'system';
  const desiredStatusBarRef = React.useRef<'light' | 'dark'>(
    activeColorScheme === 'dark' ? 'light' : 'dark'
  );
  desiredStatusBarRef.current = activeColorScheme === 'dark' ? 'light' : 'dark';

  useEffect(() => {
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const schedule = (fn: () => void, ms: number) => {
      const id = setTimeout(() => {
        timers.delete(id);
        fn();
      }, ms);
      timers.add(id);
    };
    const apply = () => {
      StatusBar.setHidden(false);
      if (useSystemStatusBarIOS) {
        // Let UIKit track Light/Dark natively via UIStatusBarStyleDefault so
        // live appearance flips, formSheet modals, and SwiftUI Menus never
        // desync status bar contrast on iOS 26.
        RNStatusBar.setBarStyle('default', false);
        return;
      }
      const target = desiredStatusBarRef.current;
      setStatusBarStyle(target, false);
      // Android navigation buttons follow the same contrast. Takes effect on
      // 3-button phones once the contrast scrim is off (`enforceContrast:
      // false` in app.json — dev and store builds, not Expo Go).
      if (Platform.OS === 'android') setAndroidNavigationBarStyle(target);
    };
    apply();
    // Android: KeyboardProvider's StatusBar compat module drops calls before currentActivity attaches.
    // iOS: re-apply once after trait/sheet transitions settle.
    const retryDelays = Platform.OS === 'android' ? [150, 600] : [150, 400];
    for (const ms of retryDelays) schedule(apply, ms);
    const appSub = AppState.addEventListener('change', (state) => {
      if (state === 'active') apply();
    });
    const appearanceSub = Appearance.addChangeListener(({ colorScheme: sys }) => {
      const { preference } = useThemeStore.getState();
      if (preference === 'system' && (sys === 'dark' || sys === 'light')) {
        desiredStatusBarRef.current = sys === 'dark' ? 'light' : 'dark';
      }
      apply();
      schedule(apply, 150);
      schedule(apply, 400);
    });
    return () => {
      timers.forEach(clearTimeout);
      timers.clear();
      appSub.remove();
      appearanceSub.remove();
    };
  }, [activeColorScheme, useSystemStatusBarIOS]);

  // iOS: apps built with the iOS 27 SDK ignore the app-level status bar calls
  // above. UIKit asks the top native screen instead, and a screen with no style
  // follows the phone's Light/Dark, not the app's (black clock on a black page).
  // Needs `UIViewControllerBasedStatusBarAppearance: true` in app.json.
  const stackMotion = useStackMotion();
  const rootScreenOptions = React.useMemo(
    () =>
      Platform.OS === 'ios'
        ? {
            ...ROOT_STACK_SCREEN_OPTIONS,
            ...stackMotion,
            statusBarStyle: activeColorScheme === 'dark' ? ('light' as const) : ('dark' as const),
          }
        : { ...ROOT_STACK_SCREEN_OPTIONS, ...stackMotion },
    [activeColorScheme, stackMotion]
  );

  const fontsReady = fontsLoaded || Boolean(fontError);

  return (
    <QueryClientProvider client={queryClient}>
      <GestureHandlerRootView style={{ flex: 1 }}>
        <ReduceMotionRoot />
        <KeyboardProvider statusBarTranslucent navigationBarTranslucent preserveEdgeToEdge enabled>
          <LanguageProvider>
            <AuthProvider>
              <SandboxProvider>
                <ToastProvider>
                  <BottomSheetModalProvider>
                    <ThemeProvider value={NAV_THEME[activeColorScheme]}>
                      {useSystemStatusBarIOS ? (
                        <RNStatusBar barStyle="default" />
                      ) : (
                        <StatusBar
                          style={activeColorScheme === 'dark' ? 'light' : 'dark'}
                        />
                      )}
                      <View className="flex-1">
                        <DeepLinkHandler />
                        <QueryCachePersistence />
                        <AnalyticsScreens />
                        <SplashGate fontsReady={fontsReady} />
                        <AuthProtection>
                          {/* Every stack is the native Stack with the platform default
                              push/pop on iOS and Android. `index` only redirects, so it
                              does not animate.
                              `freezeOnBlur`: a covered screen does not re-render. On the
                              New Architecture the stack freezes only screens two or more
                              below the top (project → Billing → Plans freezes the
                              project); the screen under the top stays live for the back
                              gesture. A frozen screen keeps its state and its effects, its
                              stores keep updating, and it renders the latest state when it
                              shows again. The stream, its cues and push run above the
                              stack (`SandboxProvider`, this layout), so they never freeze. */}
                          <Stack screenOptions={rootScreenOptions}>
                            <Stack.Screen name="index" options={{ animation: 'none' }} />
                            {/* First run (COR-161): the upgrade screen, then
                                the first project. Both open with replace from
                                `index`; nothing sits under them to swipe to. */}
                            <Stack.Screen
                              name="welcome"
                              options={{ gestureEnabled: false, animation: bootAnimation }}
                            />
                            <Stack.Screen
                              name="new"
                              options={{ gestureEnabled: false, animation: bootAnimation }}
                            />
                            {/* The Projects list: a plain page, no tab bar. */}
                            <Stack.Screen
                              name="projects/index"
                              options={{ gestureEnabled: false }}
                            />
                            <Stack.Screen
                              name="auth"
                              options={{ gestureEnabled: false, animation: bootAnimation }}
                            />
                            <Stack.Screen
                              name="projects/[id]"
                              // Back never leaves a project: no swipe-back.
                              // Only the project menu's All projects opens the
                              // list (ProjectLeftDrawer). The project stack has
                              // no swipe-back either: its left edge opens the
                              // project drawer on every project page.
                              options={{ gestureEnabled: false, animation: bootAnimation }}
                            />
                            <Stack.Screen
                              name="(settings)"
                              options={{
                                presentation: 'card',
                                fullScreenGestureEnabled: true,
                              }}
                            />
                            <Stack.Screen name="plans" options={{ fullScreenGestureEnabled: true }} />
                            <Stack.Screen name="billing" options={{ fullScreenGestureEnabled: true }} />
                            <Stack.Screen
                              name="accounts/[id]"
                              options={{ fullScreenGestureEnabled: true }}
                            />
                            {/* An invite (KRTX-1731): replaced in from `index`
                                (the first screen at boot) or pushed from the
                                switcher sheet. Accept resets the stack to the
                                project it lands in. */}
                            <Stack.Screen
                              name="invites/[id]"
                              options={{ animation: bootAnimation }}
                            />
                          </Stack>
                        </AuthProtection>
                      </View>
                      <OtaUpdateManager />
                      <PlayUpdatePrompt />
                      <LazyGlobalUpgradeSheet />
                      {/* A "Pasted text" tile's full text: sent messages and composers (`openPastedText`). */}
                      <PastedTextSheet />
                      <PortalHost />
                      <OfflineBanner />
                      <SessionEndedDialog />
                      <SsoRequiredSignOut />
                      <PushNotificationsBridge />
                      <ShareIntentBridge />
                    </ThemeProvider>
                  </BottomSheetModalProvider>
                  {/* Above every bottom sheet: dropdowns opened from inside a sheet. */}
                  <PortalHost name={OVERLAY_PORTAL_HOST} />
                  {/* Holds the launch only while an update found at boot installs. */}
                  <LaunchUpdateScreen onReady={hideNativeSplashOnly} />
                  {/* Last, outside the sheet provider: covers the navigator, every bottom sheet and the overlay portal when this build is below the API's minimum version. */}
                  <UpdateRequiredGate />
                </ToastProvider>
              </SandboxProvider>
            </AuthProvider>
          </LanguageProvider>
        </KeyboardProvider>
      </GestureHandlerRootView>
    </QueryClientProvider>
  );
}

/**
 * Handles incoming deep links (`kortix://auth/callback`, universal auth links,
 * password reset links, and public share links). Mounted inside `ToastProvider`
 * so expired or rejected auth links can surface a toast to the user.
 */
function DeepLinkHandler() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const toast = useToast();
  const { beginPasswordRecovery, clearPasswordRecovery } = useAuthContext();

  useEffect(() => {
    const scope = createDeepLinkScope();
    let isHandlingDeepLink = false;
    const queuedDeepLinks: Array<{ url: string }> = [];
    const replace = (href: Parameters<typeof router.replace>[0]) => {
      if (scope.active) router.replace(href);
    };

    const handleDeepLink = async (event: { url: string }) => {
      if (!scope.active) return;
      if (isHandlingDeepLink) {
        log.log('⏸️ Already handling deep link, queueing follow-up...');
        if (queuedDeepLinks.length < 5) queuedDeepLinks.push(event);
        return;
      }
      isHandlingDeepLink = true;

      try {
        const url = event.url;
        if (closeBrowserOnAppOpen(url, Platform.OS, WebBrowser)) {
          return;
        }
        const parsedUrl = Linking.parse(url);
        const shareUrl = resolveShareLinkUrl(url);

        log.log('🔗 Deep link received:', {
          hostname: parsedUrl.hostname,
          path: parsedUrl.path,
          scheme: parsedUrl.scheme,
          hasQuery: Boolean(parsedUrl.queryParams && Object.keys(parsedUrl.queryParams).length),
          hasFragment: url.includes('#'),
        });

        // Handle custom scheme callbacks and verified HTTPS universal links.
        if (isMobileAuthCallbackUrl(url) || isLegacyResetPasswordUrl(url)) {
          if (isRepeatedAuthCallback(url)) return;
          log.log('📧 Auth callback received, processing...');
          const isRecovery = isPasswordRecoveryUrl(url);

          try {
            // Extract hash fragment first to check for errors
            const hashIndex = url.indexOf('#');
            let hashFragment = '';
            if (hashIndex !== -1) {
              hashFragment = url.substring(hashIndex + 1);
            }
            let callbackState =
              typeof parsedUrl.queryParams?.state === 'string' ? parsedUrl.queryParams.state : null;
            if (!callbackState && hashFragment) {
              try {
                callbackState = new URLSearchParams(hashFragment).get('state');
              } catch {
                callbackState = null;
              }
            }

            // Check for errors in hash fragment first
            if (hashFragment) {
              try {
                const hashParams = new URLSearchParams(hashFragment);
                const error = hashParams.get('error');
                const errorCode = hashParams.get('error_code');
                const errorDescription = hashParams.get('error_description');

                if (error) {
                  log.log('⚠️ Auth callback error detected:', { error, errorCode, errorDescription });

                  // Handle expired OTP/link
                  if (errorCode === 'otp_expired' || error === 'access_denied') {
                    const errorMessage = errorDescription
                      ? decodeAuthErrorDescription(errorDescription)
                      : 'This email link has expired. Please request a new one.';

                    log.log('⚠️ Link expired, redirecting to auth');
                    toast.error(errorMessage);
                    replace('/auth');
                    return;
                  }

                  // Other errors - surface description or fallback and redirect to auth
                  log.error('❌ Auth callback error:', error);
                  toast.error(
                    errorDescription
                      ? decodeAuthErrorDescription(errorDescription)
                      : 'Authentication failed. Please try again.'
                  );
                  replace('/auth');
                  return;
                }
              } catch (hashParseError) {
                log.warn('⚠️ Error parsing hash fragment for errors:', hashParseError);
              }
            }

            // Check for error in query params
            const errorParam = parsedUrl.queryParams?.error;
            if (errorParam) {
              const errorDescription =
                typeof parsedUrl.queryParams?.error_description === 'string'
                  ? decodeAuthErrorDescription(parsedUrl.queryParams.error_description)
                  : null;
              const errorCode =
                typeof parsedUrl.queryParams?.error_code === 'string'
                  ? parsedUrl.queryParams.error_code
                  : null;
              log.error('❌ Auth callback error in query params:', errorParam);
              if (errorCode === 'otp_expired' || errorParam === 'access_denied') {
                toast.error(errorDescription ?? 'This email link has expired. Please request a new one.');
              } else {
                toast.error(errorDescription ?? 'Authentication failed. Please try again.');
              }
              replace('/auth');
              return;
            }

            // Check for terms_accepted in query params
            const termsAccepted = parsedUrl.queryParams?.terms_accepted === 'true';
            // Default to index (splash) screen - it will route based on user state
            // Only use explicit returnUrl if provided (e.g., from web redirect)
            const returnUrl = (parsedUrl.queryParams?.returnUrl as string) || '/';

            const code =
              typeof parsedUrl.queryParams?.code === 'string' ? parsedUrl.queryParams.code : null;
            const handoffCode = readMobileHandoffCode(url);

            log.log('🔑 Auth callback credential:', {
              hasHandoffCode: !!handoffCode,
              hasCode: !!code,
              isRecovery,
              termsAccepted,
              returnUrl,
            });

            if (handoffCode || code) {
              const endExchange = beginAuthCallbackExchange();
              try {
                const callback = await consumeAuthCallbackPkce(callbackState);
                if (!callback.ok) {
                  log.warn('⚠️ Auth callback rejected: missing or invalid state');
                  toast.error('This sign-in link has expired or is invalid. Please request a new one.');
                  replace('/auth');
                  return;
                }

                if (isMobileRegistrationHandoffUrl(url)) {
                  await grantWebRegistrationHandoff();
                }
                if (isRecovery) {
                  beginPasswordRecovery();
                }
                // A sign-in finishes in this launch: the person's provider names its method.
                analytics.authStarted();

                let callbackUser: {
                  email?: string | null;
                  user_metadata?: Record<string, unknown>;
                } | null = null;
                let callbackSession: Parameters<typeof mfaChallengeRequired>[0] = null;
                let sessionError: { message?: string } | null = null;

                if (handoffCode) {
                  if (!callback.codeVerifier) {
                    if (isRecovery) clearPasswordRecovery();
                    await clearWebRegistrationHandoff();
                    log.warn('⚠️ Auth callback rejected: missing PKCE verifier');
                    toast.error('This sign-in link has expired or is invalid. Please request a new one.');
                    replace('/auth');
                    return;
                  }
                  log.log('✅ Exchanging one-time mobile handoff code...');
                  const exchanged = await exchangeMobileHandoff({
                    apiUrl: API_URL,
                    code: handoffCode,
                    codeVerifier: callback.codeVerifier,
                    state: callbackState ?? '',
                  });
                  if (exchanged.session) {
                    const { data, error } = await supabase.auth.setSession(exchanged.session);
                    callbackUser = data.user;
                    callbackSession = data.session;
                    sessionError = error;
                  } else {
                    sessionError = exchanged.error ?? { message: 'Could not finish signing in.' };
                  }
                } else if (code) {
                  log.log('✅ Exchanging auth callback code...');
                  const { data, error } = await supabase.auth.exchangeCodeForSession(code);
                  callbackUser = data.user;
                  callbackSession = data.session;
                  sessionError = error;
                }

                if (sessionError) {
                  if (isRecovery) clearPasswordRecovery();
                  await clearWebRegistrationHandoff();
                  log.error('❌ Failed to establish session:', sessionError);
                  toast.error(sessionError.message || 'Could not complete sign in. Please try again.');
                  replace('/auth');
                  return;
                }

                log.log('✅ Session set! User logged in:', callbackUser?.email);

                // Immediately invalidate React Query cache to fetch fresh account state
                log.log('🔄 Invalidating cache to fetch fresh account state');
                queryClient.invalidateQueries({ queryKey: ['account-state'] });

                // Save terms acceptance date if terms were accepted and not already saved
                if (termsAccepted && callbackUser) {
                  const currentMetadata = callbackUser.user_metadata || {};
                  if (!currentMetadata.terms_accepted_at) {
                    try {
                      await supabase.auth.updateUser({
                        data: {
                          ...currentMetadata,
                          terms_accepted_at: new Date().toISOString(),
                        },
                      });
                      log.log('✅ Terms acceptance date saved to metadata');
                    } catch (updateError) {
                      log.warn('⚠️ Failed to save terms acceptance:', updateError);
                    }
                  }
                }

                // Small delay to ensure auth state propagates
                if (!(await scope.pause(100))) return;

                if (isRecovery) {
                  const nextRoute = mfaChallengeRequired(callbackSession)
                    ? '/auth/mfa'
                    : ('/auth/reset-password' as Href);
                  log.log(`🚀 Recovery session ready, navigating to ${String(nextRoute)}...`);
                  replace(nextRoute);
                  return;
                }

                // Always navigate to splash screen - it will determine the correct destination
                // This ensures smooth transition with loader while checking account state
                log.log('🚀 Navigating to splash screen to determine next step...');
                replace('/');
              } finally {
                endExchange();
              }
            } else {
              // No handoff code or authorization code: a malformed or unrelated URL.
              log.warn('⚠️ No auth credential found in URL - redirecting to auth');
              toast.error('Could not complete sign in. Please try again.');
              replace('/auth');
            }
          } catch (err) {
            if (isRecovery) clearPasswordRecovery();
            await clearWebRegistrationHandoff();
            log.error('❌ Error handling auth callback:', err);
            toast.error('Could not complete sign in. Please try again.');
            replace('/auth');
          }
        } else if (shareUrl) {
          // No in-app share screen: open the web share page in the in-app
          // browser. `+native-intent.ts` keeps the router from navigating.
          log.log('🔗 Share link received, opening in the in-app browser');
          WebBrowser.openBrowserAsync(shareUrl, {
            ...IN_APP_BROWSER_OPTIONS,
            presentationStyle: WebBrowser.WebBrowserPresentationStyle.PAGE_SHEET,
          }).catch((error) => {
            log.warn('⚠️ Failed to open share link:', error);
          });
        } else {
          log.log('ℹ️ Not an auth callback, path:', parsedUrl.path);
        }
      } catch (err) {
        log.error('❌ Unexpected deep-link error:', err);
      } finally {
        authCallbackSettled(event.url);
        isHandlingDeepLink = false;
        if (scope.active && queuedDeepLinks.length > 0) {
          const next = queuedDeepLinks.shift()!;
          void handleDeepLink(next);
        }
      }
    };

    const subscription = Linking.addEventListener('url', handleDeepLink);

    // Handle initial URL (app opened via deep link)
    Linking.getInitialURL()
      .then((url) => {
        if (url) {
          log.log('🔗 Initial URL found');
          // Small delay to ensure app is ready
          scope.schedule(() => {
            void handleDeepLink({ url });
          }, 500);
        }
      })
      .catch(() => {});

    return () => {
      scope.dispose();
      subscription.remove();
    };
  }, [beginPasswordRecovery, clearPasswordRecovery, queryClient, router, toast]);

  return null;
}

/**
 * One `$screen` per route change, named by the route file
 * (`/projects/:id/sessions`), never by the path, which holds ids
 * (lib/analytics/config.ts `screenNameOf`).
 */
function AnalyticsScreens() {
  const pathname = usePathname();
  const segments = useSegments() as string[];
  const segmentsRef = React.useRef(segments);
  segmentsRef.current = segments;

  useEffect(() => {
    analytics.screen(segmentsRef.current);
  }, [pathname]);

  return null;
}

/**
 * Keeps the persisted query cache on the signed-in user (lib/query/query-cache):
 * a sign-in restores that user's lists, a sign-out or another user forgets the
 * previous user's. The start screen awaits the same restore before it routes.
 * Going to the background writes a pending change at once: the system may end
 * the app before the write timer fires.
 */
function QueryCachePersistence() {
  const queryClient = useQueryClient();
  const { user, isLoading: authLoading } = useAuthContext();
  const userId = user?.id ?? null;

  useEffect(() => {
    if (authLoading) return;
    void queryCachePersistence.bind(queryClient, userId);
    // The saved copies of transcripts follow the same user (lib/session).
    bindSavedCopies(userId);
  }, [queryClient, userId, authLoading]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        void queryCachePersistence.flush();
        const { flushTabStorePersistence } =
          require('@/stores/tab-store') as typeof import('@/stores/tab-store');
        flushTabStorePersistence();
      }
    });
    return () => subscription.remove();
  }, []);

  return null;
}

/**
 * Hides the native splash when the start route has resolved: fonts, auth, and
 * the landing decision run concurrently under the splash (KRTX-244). One
 * loader at boot — the splash — and the first screen is the destination.
 */
function SplashGate({ fontsReady }: { fontsReady: boolean }) {
  const { isLoading: authLoading, isAuthenticated, mfaRequired, passwordRecoveryRequired } = useAuthContext();
  const segment = (useSegments() as string[])[0];
  const landingSettled = useBootStore((s) => s.landingSettled);
  const timedOut = useBootStore((s) => s.timedOut);
  const splashHidden = useBootStore((s) => s.splashHidden);
  const themeLoaded = useThemeStore((s) => s.isLoaded);

  useEffect(() => {
    if (
      shouldHideSplash({
        splashHidden,
        timedOut,
        fontsReady,
        themeLoaded,
        authLoading,
        // A session that owes a TOTP code or password recovery lands under `/auth`.
        authenticated: isAuthenticated && !mfaRequired && !passwordRecoveryRequired,
        segment,
        landingSettled,
      })
    ) {
      // Wait one animation frame so the first screen paints before lifting the
      // native splash (prevents a single-frame blank flash on Android).
      const frame = requestAnimationFrame(() => hideSplash());
      return () => cancelAnimationFrame(frame);
    }
  }, [splashHidden, timedOut, fontsReady, themeLoaded, authLoading, isAuthenticated, mfaRequired, passwordRecoveryRequired, segment, landingSettled]);

  return null;
}

function AuthProtection({ children }: { children: React.ReactNode }) {
  const { isAuthenticated, mfaRequired, passwordRecoveryRequired, isLoading: authLoading } = useAuthContext();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    // Don't do anything while auth is loading
    if (authLoading) return;

    // Signed out: only the auth screens. A session that owes a TOTP code: only
    // /auth/mfa. A password recovery session: only /auth/reset-password.
    // Signed in: never the auth screens, so back navigation and gestures cannot
    // show them (lib/auth/mfa authRedirect).
    const to = authRedirect({ isAuthenticated, mfaRequired, passwordRecoveryRequired, segments });
    if (to) {
      log.log(`🚫 Route not allowed for this auth state, redirecting to ${to}`);
      router.replace(to as Href);
    }
  }, [isAuthenticated, mfaRequired, passwordRecoveryRequired, authLoading, segments, router]);

  return <>{children}</>;
}
