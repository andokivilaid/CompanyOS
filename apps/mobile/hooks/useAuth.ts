import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase, SUPABASE_AUTH_STORAGE_KEY } from '@/api/supabase';
import { clearStoredSession, sessionStorage } from '@/lib/auth/session-storage';
import * as WebBrowser from 'expo-web-browser';
import * as Linking from 'expo-linking';
import { Platform, AppState, AppStateStatus } from 'react-native';
import { useQueryClient } from '@tanstack/react-query';
import {
  clearWebRegistrationHandoff,
  consumeAuthCallbackPkce,
  createAuthCallbackRedirect,
  EMAIL_LINK_STATE_TTL_MS,
  grantWebRegistrationHandoff,
} from '@/lib/auth/callback-state';
import { readCallbackError } from '@/lib/auth/callback-error';
import { exchangeMobileHandoff, readMobileHandoffCode } from '@/lib/auth/mobile-handoff';
import { API_URL } from '@/api/config';
import { mfaChallengeRequired, verifiedTotpFactor } from '@/lib/auth/mfa';
import { admitMobileOAuthSession } from '@/lib/auth/mobile-admission';
import { armOAuthAdmission, disarmOAuthAdmission, takeOAuthAdmission } from '@/lib/auth/oauth-admission';
import { isAuthCallbackExchanging, waitForAuthCallbackExchange } from '@/lib/auth/oauth-callback-sync';
import { oauthQueryParams, prefersEphemeralAuthSession } from '@/lib/auth/oauth-browser';
import { parsePersistedSession, sessionForNullAuthResult } from '@/lib/auth/persisted-session';
import { sessionExpiry } from '@/lib/auth/session-expiry-monitor';
import { signOutThisDevice } from '@/lib/auth/sign-out';
import { keysToClear } from '@/lib/auth/sign-out-keys';
import {
  buildMobileRegistrationUrl,
  isMobileRegistrationHandoffUrl,
} from '@/lib/auth/web-registration-handoff';
import { KORTIX_WEB_URL } from '@/lib/kortix-web';
import { applyProfileLocale } from '@/lib/utils/i18n';
import { withDeadline } from '@/lib/utils/with-deadline';
import { unregisterPushOnSignOut } from '@/lib/notifications/registration';

import type {
  AuthState,
  SignInCredentials,
  SignUpCredentials,
  OAuthProvider,
  PasswordResetRequest,
  AuthError,
} from '@/lib/utils/auth-types';
import type { Session, AuthChangeEvent } from '@supabase/supabase-js';
import { log, setLoggerUserId } from '@/lib/logger';
import { analytics } from '@/lib/analytics';
import { queryCachePersistence } from '@/lib/query/query-cache';
import { releaseSavedCopies } from '@/lib/session/saved-copy-registry';
import { releaseDictation } from '@/lib/session/dictation-lifecycle';
import { removeAllClips } from '@/lib/session/dictation-clips';

/**
 * Sign-out: reset the in-memory stores that hold the previous user's data.
 * Clearing storage alone is not enough: a store keeps its state in memory and
 * writes it back on its next update, so the next user to sign in without a
 * relaunch would see the previous user's tabs and queue. Device preferences
 * (theme, sounds, notifications) are not reset.
 *
 * All user stores are lazy-required here so importing `useAuth` at boot does
 * not trigger a thundering herd of Zustand `persist` AsyncStorage reads.
 */
function resetUserStores() {
  const { useArtifactChatStore } =
    require('@/stores/artifact-chat-store') as typeof import('@/stores/artifact-chat-store');
  const { useArtifactViewerStore } =
    require('@/stores/artifact-viewer-store') as typeof import('@/stores/artifact-viewer-store');
  const { useTabStore } = require('@/stores/tab-store') as typeof import('@/stores/tab-store');
  const { useMessageQueueStore } =
    require('@/stores/message-queue-store') as typeof import('@/stores/message-queue-store');
  const { useCurrentAccountStore } =
    require('@/stores/current-account-store') as typeof import('@/stores/current-account-store');
  const { useLastProjectStore } =
    require('@/stores/last-project-store') as typeof import('@/stores/last-project-store');
  const { useSelectedProjectStore } =
    require('@/stores/selected-project-store') as typeof import('@/stores/selected-project-store');
  const { useComposerDraftStore } =
    require('@/stores/composer-draft-store') as typeof import('@/stores/composer-draft-store');
  const { usePastedTextStore } =
    require('@/stores/pasted-text-store') as typeof import('@/stores/pasted-text-store');
  const { useSessionPromptRequestStore } =
    require('@/stores/session-prompt-request-store') as typeof import('@/stores/session-prompt-request-store');
  const { useToolFilePreviewStore } =
    require('@/stores/tool-file-preview-store') as typeof import('@/stores/tool-file-preview-store');
  const { useToolPreviewStore } =
    require('@/stores/tool-preview-store') as typeof import('@/stores/tool-preview-store');
  const { useFailedSendStore } =
    require('@/lib/session/failed-sends') as typeof import('@/lib/session/failed-sends');
  const { useInboxViewStore } =
    require('@/stores/inbox-view-store') as typeof import('@/stores/inbox-view-store');
  const { useSessionFilterStore } =
    require('@/stores/session-filter-store') as typeof import('@/stores/session-filter-store');
  const { useSessionTreeStore } =
    require('@/stores/session-tree-store') as typeof import('@/stores/session-tree-store');
  const { skippedInvites } =
    require('@/lib/invites/invite-landing') as typeof import('@/lib/invites/invite-landing');
  const { Image } = require('expo-image') as typeof import('expo-image');
  const FileSystem =
    require('expo-file-system/legacy') as typeof import('expo-file-system/legacy');
  const { clearLibrarySnapshots } =
    require('@/lib/projects/library-snapshots') as typeof import('@/lib/projects/library-snapshots');

  useArtifactChatStore.setState({ attached: null });
  useArtifactViewerStore.getState().reset();
  useTabStore.getState().reset();
  useMessageQueueStore.getState().reset();
  useCurrentAccountStore.getState().reset();
  useLastProjectStore.getState().reset();
  useSelectedProjectStore.getState().reset();
  // Typed drafts are the user's text; drops pending writes too.
  useComposerDraftStore.getState().reset();
  // Unsent messages are the user's text too.
  useFailedSendStore.getState().reset();
  // In-memory sheets, pending prompts, and skipped invites belong to this user.
  usePastedTextStore.getState().close();
  useSessionPromptRequestStore.setState({ request: null });
  useToolFilePreviewStore.setState({ path: null, line: undefined, caption: null, addToChat: null });
  useToolPreviewStore.getState().closePreview();
  skippedInvites.clear();
  // Cached images (search results, generated images, avatars) were the user's.
  void Image.clearDiskCache().catch(() => {});
  void Image.clearMemoryCache().catch(() => {});
  clearLibrarySnapshots();
  // A session search is the user's text too.
  useInboxViewStore.getState().reset();
  useSessionFilterStore.getState().reset();
  useSessionTreeStore.getState().reset();
  // Tab screenshots of older app versions (the feature is gone): delete the
  // folder they left. `keysToClear` drops their `tab-screenshots` key.
  if (FileSystem.documentDirectory) {
    void FileSystem.deleteAsync(`${FileSystem.documentDirectory}tab-screenshots/`, { idempotent: true }).catch(() => {});
  }
}

// Complete any pending auth sessions (required for web)
WebBrowser.maybeCompleteAuthSession();

/**
 * Upper bound on the initial session restore. `getSession()` waits on a token
 * refresh that auth-js retries for up to 30 s; past this deadline the persisted
 * session decides the first screen and `onAuthStateChange` corrects it.
 */
const AUTH_RESTORE_DEADLINE_MS = 8_000;
const AUTH_RESTORE_TIMED_OUT = Symbol('auth-restore-timed-out');

type StoredSessionRead =
  | { ok: true; raw: string | null }
  | { ok: false; raw: null };

/** The raw session supabase-js persisted, plus whether storage answered without error. */
async function readStoredSession(): Promise<StoredSessionRead> {
  if (!SUPABASE_AUTH_STORAGE_KEY) return { ok: false, raw: null };
  try {
    const raw = await sessionStorage.getItem(SUPABASE_AUTH_STORAGE_KEY);
    return { ok: true, raw };
  } catch (error) {
    log.warn('⚠️ Could not read the persisted session:', error);
    return { ok: false, raw: null };
  }
}

/** The raw session supabase-js persisted, or null when absent or unreadable. */
async function readStoredSessionRaw(): Promise<string | null> {
  return (await readStoredSession()).raw;
}

function redactAuthUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const redact = (params: URLSearchParams) => {
      for (const key of ['access_token', 'refresh_token', 'code', 'state']) {
        if (params.has(key)) params.set(key, '[redacted]');
      }
    };
    redact(parsed.searchParams);
    if (parsed.hash.startsWith('#')) {
      const hashParams = new URLSearchParams(parsed.hash.slice(1));
      redact(hashParams);
      parsed.hash = hashParams.toString();
    }
    return parsed.toString();
  } catch {
    return '[invalid-url]';
  }
}

function isExpectedAuthCallbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === 'kortix:' && parsed.hostname === 'auth' && parsed.pathname === '/callback'
    );
  } catch {
    return false;
  }
}

function extractAuthCallbackState(url: string): string | null {
  try {
    const parsed = new URL(url);
    const queryState = parsed.searchParams.get('state');
    if (queryState) return queryState;
    if (parsed.hash.startsWith('#')) {
      return new URLSearchParams(parsed.hash.slice(1)).get('state');
    }
  } catch {}
  return null;
}

/**
 * What the auth context shows. No `session`: a token refresh replaces it about
 * once an hour, and code that needs the token reads it at call time
 * (`getAuthToken`, `api/config.ts`). `mfaRequired`: the session owes a TOTP
 * code before it reaches the app (lib/auth/mfa).
 */
export type UserState = Omit<AuthState, 'session'> & { mfaRequired: boolean };

/**
 * The state for a session from the restore or an auth event. The same user
 * with the same data keeps the previous object, so a token refresh does not
 * re-render every consumer of the auth context. Another user, changed user
 * data, a change of signed-in state, or a change of `mfaRequired` (a TOTP
 * verify) replaces it.
 */
function nextAuthState(prev: UserState, session: Session | null): UserState {
  const user = session?.user ?? null;
  const mfaRequired = mfaChallengeRequired(session);
  if (
    !prev.isLoading &&
    prev.isAuthenticated === !!session &&
    prev.mfaRequired === mfaRequired &&
    JSON.stringify(prev.user) === JSON.stringify(user)
  ) {
    return prev;
  }
  return { user, isLoading: false, isAuthenticated: !!session, mfaRequired };
}

export function useAuth() {
  const queryClient = useQueryClient();
  const [authState, setAuthState] = useState<UserState>({
    user: null,
    isLoading: true,
    isAuthenticated: false,
    mfaRequired: false,
  });

  const [error, setError] = useState<AuthError | null>(null);
  const [oauthRejection, setOauthRejection] = useState<string | null>(null);
  const [passwordRecoveryRequired, setPasswordRecoveryRequired] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const beginPasswordRecovery = useCallback(() => setPasswordRecoveryRequired(true), []);
  const clearPasswordRecovery = useCallback(() => setPasswordRecoveryRequired(false), []);
  const oauthSessionActiveRef = useRef<boolean>(false);
  const androidOAuthCleanupRef = useRef<(() => void) | null>(null);
  // True once a real auth answer (restore or auth event) has set the state, so
  // the stalled-restore fallback never overwrites it.
  const authResolvedRef = useRef<boolean>(false);
  // Bumped by every auth state write. A write that awaited a storage read
  // drops its result when a newer write happened meanwhile.
  const authSeqRef = useRef<number>(0);

  // Tear down any pending Android OAuth AppState listener/timeout on unmount.
  useEffect(() => {
    return () => {
      androidOAuthCleanupRef.current?.();
      androidOAuthCleanupRef.current = null;
    };
  }, []);

  // Initialize session once on mount
  useEffect(() => {
    let mounted = true;

    const applyRestoredSession = async (restored: Session | null) => {
      if (!mounted || authResolvedRef.current) return;
      const seq = ++authSeqRef.current;
      // A null restore after a retryable refresh failure keeps the stored session.
      const session =
        restored ?? sessionForNullAuthResult('RESTORE', await readStoredSessionRaw());
      if (!mounted || seq !== authSeqRef.current) return;
      authResolvedRef.current = true;

      // Update logger with user ID
      setLoggerUserId(session?.user?.id || null);
      analytics.setUser(session?.user ?? null);

      setAuthState((prev) => nextAuthState(prev, session));
      void applyProfileLocale(session?.user);
    };

    // The session on disk, until a real auth answer arrives.
    const showStoredSession = (session: Session | null) => {
      if (!mounted || authResolvedRef.current) return;
      setLoggerUserId(session?.user?.id || null);
      analytics.setUser(session?.user ?? null);
      setAuthState((prev) => nextAuthState(prev, session));
      void applyProfileLocale(session?.user);
    };

    // The restore stalled or failed: decide from the session on disk. A stored
    // session opens the app while the refresh continues; none means signed out.
    const applyPersistedSession = async () => {
      showStoredSession(parsePersistedSession(await readStoredSessionRaw()));
    };

    // A stored session paints the app at once: getSession() can wait on a
    // network token refresh. A confirmed empty storage read (no error, null
    // value) likewise resolves signed-out promptly instead of stalling up to
    // AUTH_RESTORE_DEADLINE_MS on getSession(); getSession() and
    // onAuthStateChange still reconcile in the background.
    void readStoredSession().then(({ ok, raw }) => {
      const stored = parsePersistedSession(raw);
      if (stored) {
        showStoredSession(stored);
      } else if (ok && raw === null) {
        showStoredSession(null);
      }
    });

    const restore: Promise<{ data: { session: Session | null } }> = supabase.auth.getSession();
    withDeadline(restore, AUTH_RESTORE_DEADLINE_MS, AUTH_RESTORE_TIMED_OUT)
      .then((result) => {
        if (result !== AUTH_RESTORE_TIMED_OUT) return applyRestoredSession(result.data.session);
        log.warn('⚠️ Session restore exceeded the deadline; using the persisted session');
        // A late restore still wins over the fallback.
        restore
          .then(({ data: { session } }) => applyRestoredSession(session))
          .catch(() => {});
        return applyPersistedSession();
      })
      .catch((error: unknown) => {
        log.warn('⚠️ Session restore failed; using the persisted session:', error);
        return applyPersistedSession();
      });

    return () => {
      mounted = false;
    };
  }, []); // Only run once on mount

  // Handle auth state changes
  useEffect(() => {
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(
      async (_event: AuthChangeEvent, session: Session | null) => {
        try {
          // Only log significant auth events, not every state change
          if (_event === 'SIGNED_IN' || _event === 'SIGNED_OUT' || _event === 'TOKEN_REFRESHED') {
            log.log('🔄 Auth state changed:', _event);
          }

          // Bumped before any await: a restore that is still reading storage must
          // not write its (possibly signed-in) result after this event, including
          // while the OAuth admission check below runs.
          const seq = ++authSeqRef.current;

          // Login-only gate for direct mobile OAuth sign-up only. Password and magic
          // link sign-in, plus session hydration, must not consult the new-user window
          // — a user who registered separately on the web can sign in immediately.
          if (_event === 'SIGNED_IN' && takeOAuthAdmission()) {
            if (!(await admitMobileOAuthSession(session))) {
              log.warn(
                '🚫 New direct OAuth user on mobile — signing out (register on the web first)'
              );
              setOauthRejection('No account found. Create an account on the web first.');
              analytics.authRejected();
              sessionExpiry.disarm();
              await unregisterPushOnSignOut();
              await signOutThisDevice(supabase.auth);
              return;
            }
          }

          if (!session && _event !== 'SIGNED_OUT') {
            // INITIAL_SESSION is null after a retryable refresh failure while the
            // refresh token is still stored: the user stays signed in.
            session = sessionForNullAuthResult(_event, await readStoredSessionRaw());
            if (seq !== authSeqRef.current) return;
          }

          // Update logger with user ID
          setLoggerUserId(session?.user?.id || null);
          analytics.setUser(session?.user ?? null, _event === 'SIGNED_IN');

          if (_event === 'PASSWORD_RECOVERY' && session) {
            setPasswordRecoveryRequired(true);
          } else if (_event === 'SIGNED_OUT' || !session) {
            setPasswordRecoveryRequired(false);
          }

          authResolvedRef.current = true;
          setAuthState((prev) => nextAuthState(prev, session));
          void applyProfileLocale(session?.user);
        } catch (err) {
          log.error('❌ Auth state change handler failed:', err);
        }
      }
    );

    return () => subscription.unsubscribe();
  }, []);

  const signIn = useCallback(
    async ({ email, password }: SignInCredentials) => {
      try {
        log.log('🎯 Sign in attempt:', email);
        analytics.authStarted('email');
        setError(null);
        setAuthState((prev) => ({ ...prev, isLoading: true }));

        const { data, error: signInError } = await supabase.auth.signInWithPassword({
          email,
          password,
        });

        if (signInError) {
          log.error('❌ Sign in error:', signInError.message);
          setError({ message: signInError.message, status: signInError.status });
          setAuthState((prev) => ({ ...prev, isLoading: false }));
          return { success: false, error: signInError };
        }

        log.log('✅ Sign in successful:', data.user?.email);

        // Immediately invalidate React Query cache to fetch fresh account state
        log.log('🔄 Invalidating cache to fetch fresh account state');
        queryClient.invalidateQueries({ queryKey: ['account-state'] });

        setAuthState((prev) => ({ ...prev, isLoading: false }));
        return { success: true, data };
      } catch (err: any) {
        log.error('❌ Sign in exception:', err);
        const error = { message: err.message || 'An unexpected error occurred' };
        setError(error);
        setAuthState((prev) => ({ ...prev, isLoading: false }));
        return { success: false, error };
      }
    },
    [queryClient]
  );

  const signUp = useCallback(
    async ({ email, password, fullName }: SignUpCredentials) => {
      try {
        log.log('🎯 Sign up attempt:', email);
        analytics.authStarted('email');
        setError(null);
        setAuthState((prev) => ({ ...prev, isLoading: true }));

        const normalizedEmail = email.trim().toLowerCase();

        const { error: signUpError } = await supabase.auth.signUp({
          email: normalizedEmail,
          password,
          options: {
            data: fullName ? { full_name: fullName } : undefined,
            emailRedirectTo: await createAuthCallbackRedirect(undefined, { ttlMs: EMAIL_LINK_STATE_TTL_MS }),
          },
        });

        const alreadyExists =
          !!signUpError &&
          (/already registered|already exists/i.test(signUpError.message) ||
            signUpError.status === 422);

        if (signUpError && !alreadyExists) {
          log.error('❌ Sign up error:', signUpError.message);
          setError({ message: signUpError.message, status: signUpError.status });
          setAuthState((prev) => ({ ...prev, isLoading: false }));
          return { success: false, error: signUpError };
        }

        // Mirror web signUpWithPassword: immediately establish a session. When
        // Supabase email confirmations are off (local default) this signs the
        // user in; when on (cloud) it reports "email not confirmed" and we
        // surface that instead.
        const { data: signInData, error: signInError } = await supabase.auth.signInWithPassword({
          email: normalizedEmail,
          password,
        });

        if (signInError) {
          if (/not confirmed|email_not_confirmed/i.test(signInError.message)) {
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            return { success: true, requiresEmailConfirmation: true };
          }
          if (alreadyExists) {
            const error = {
              message: 'An account with this email already exists. Try signing in instead.',
            };
            setError(error);
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            return { success: false, error };
          }
          log.error('❌ Sign up sign-in error:', signInError.message);
          setError({ message: signInError.message, status: signInError.status });
          setAuthState((prev) => ({ ...prev, isLoading: false }));
          return { success: false, error: signInError };
        }

        log.log('✅ Sign up successful:', signInData.user?.email);
        queryClient.invalidateQueries({ queryKey: ['account-state'] });
        setAuthState((prev) => ({ ...prev, isLoading: false }));
        return { success: true, data: signInData };
      } catch (err: any) {
        log.error('❌ Sign up exception:', err);
        const error = { message: err.message || 'An unexpected error occurred' };
        setError(error);
        setAuthState((prev) => ({ ...prev, isLoading: false }));
        return { success: false, error };
      }
    },
    [queryClient]
  );

  /**
   * Sign in with OAuth provider (Supabase standard implementation)
   *
   * Uses Supabase's OAuth flow:
   * - iOS Google: WebBrowser.openAuthSessionAsync (ASWebAuthenticationSession), shared with Safari
   * - Android Google: Linking.openURL (external browser) + deep link callback
   * - Android Other: Linking.openURL (external browser) + deep link callback
   * - Apple: Native Apple Authentication on iOS
   * - 'sso': enterprise SSO for `ssoEmail`, completed by the web auth page
   *   (registration handoff), then the same browser + callback path as Google,
   *   but in an ephemeral session
   */
  const signInWithOAuth = useCallback(async (provider: OAuthProvider | 'sso', ssoEmail?: string) => {
    // Prevent multiple simultaneous OAuth sessions before minting a new callback state.
    if (oauthSessionActiveRef.current) {
      log.warn('⚠️ OAuth session already in progress');
      return {
        success: false,
        error: { message: 'An authentication session is already in progress' },
      };
    }
    oauthSessionActiveRef.current = true;

    try {
      log.log('🎯 OAuth sign in attempt:', provider);
      analytics.authStarted(provider);
      setError(null);
      setAuthState((prev) => ({ ...prev, isLoading: true }));

      // ========================================
      // NATIVE APPLE SIGN-IN (iOS only)
      // Uses expo-apple-authentication for the best UX
      // ========================================
      if (provider === 'apple' && Platform.OS === 'ios') {
        log.log('🍎 Using native Apple Authentication for iOS');
        armOAuthAdmission();

        try {
          const AppleAuthentication =
            require('expo-apple-authentication') as typeof import('expo-apple-authentication');
          const available = await AppleAuthentication.isAvailableAsync();
          if (!available) {
            disarmOAuthAdmission();
            oauthSessionActiveRef.current = false;
            const unavailableError = { message: 'Sign in with Apple is not available on this device.' };
            setError(unavailableError);
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            return { success: false, error: unavailableError };
          }

          const credential = await AppleAuthentication.signInAsync({
            requestedScopes: [
              AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
              AppleAuthentication.AppleAuthenticationScope.EMAIL,
            ],
          });

          log.log('✅ Apple credential received:', credential.user);

          if (!credential.identityToken) {
            disarmOAuthAdmission();
            oauthSessionActiveRef.current = false;
            const tokenError = { message: 'Apple did not return an identity token. Please try again.' };
            setError(tokenError);
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            return { success: false, error: tokenError };
          }

          // Sign in to Supabase with Apple ID token
          const { data, error: appleError } = await supabase.auth.signInWithIdToken({
            provider: 'apple',
            token: credential.identityToken,
          });

          if (appleError) {
            disarmOAuthAdmission();
            oauthSessionActiveRef.current = false;
            log.error('❌ Apple sign in error:', appleError.message);
            setError({ message: appleError.message });
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            return { success: false, error: appleError };
          }

          log.log('✅ Apple sign in successful');

          // Immediately invalidate React Query cache to fetch fresh account state
          log.log('🔄 Invalidating cache to fetch fresh account state');
          queryClient.invalidateQueries({ queryKey: ['account-state'] });

          oauthSessionActiveRef.current = false;
          setAuthState((prev) => ({ ...prev, isLoading: false }));
          return { success: true, data };
        } catch (appleErr: any) {
          disarmOAuthAdmission();
          oauthSessionActiveRef.current = false;
          if (appleErr.code === 'ERR_REQUEST_CANCELED') {
            log.log('⚠️ Apple sign in cancelled by user');
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            return { success: false, error: { message: 'Sign in cancelled' } };
          }
          throw appleErr;
        }
      }

      // ========================================
      // SUPABASE OAUTH FLOW (Google and other providers)
      // Uses web-based OAuth for all providers:
      // - iOS Google: WebBrowser.openAuthSessionAsync (ASWebAuthenticationSession), shared with Safari
      // - Android Google: External browser via Linking.openURL (reliable callback handling)
      // - Other providers: Platform-specific browser handling
      // ========================================

      const redirectTo = await createAuthCallbackRedirect(undefined, { admission: true });

      log.log('📊 Redirect URL:', redirectTo, 'Platform:', Platform.OS);

      // Get OAuth URL from Supabase. GoTrue answers 404 for a domain with no
      // SSO provider; that error surfaces like any other.
      const { data, error: oauthError } =
        provider === 'sso'
          ? await supabase.auth.signInWithSSO({
              domain: ssoEmail?.split('@')[1] ?? '',
              options: { redirectTo, skipBrowserRedirect: true },
            })
          : await supabase.auth.signInWithOAuth({
              provider,
              options: {
                redirectTo,
                skipBrowserRedirect: true,
                queryParams: oauthQueryParams(provider),
              },
            });

      if (oauthError) {
        log.error('❌ OAuth error:', oauthError.message);
        oauthSessionActiveRef.current = false;
        setError({ message: oauthError.message });
        setAuthState((prev) => ({ ...prev, isLoading: false }));
        return { success: false, error: oauthError };
      }

      if (!data?.url) {
        log.error('❌ No OAuth URL returned');
        const error = { message: 'Failed to get authentication URL' };
        oauthSessionActiveRef.current = false;
        setError(error);
        setAuthState((prev) => ({ ...prev, isLoading: false }));
        return { success: false, error };
      }

      // SSO: the signInWithSSO call above is only a probe, so a domain with no
      // SSO provider surfaces its error in-app. GoTrue drops a `redirectTo`
      // missing from its allow-list and falls back to SITE_URL, so the IdP
      // would land on web and the app would stay signed out (KRTX-2052). The
      // web origin is always allowed: web auth runs SSO and hands the session
      // back through `kortix://auth/callback`. Reuse the state already in
      // `redirectTo`; a second state would overwrite the persisted one.
      const authUrl =
        provider === 'sso'
          ? buildMobileRegistrationUrl(
              KORTIX_WEB_URL,
              new URL(redirectTo).searchParams.get('state') ?? '',
              ssoEmail,
            )
          : data.url;

      log.log('🌐 Opening OAuth URL:', authUrl);

      try {
        armOAuthAdmission();

        // ========================================
        // ANDROID: Use external browser via Linking.openURL
        // Chrome Custom Tabs don't properly handle custom URL scheme redirects
        // The external browser (Chrome, Firefox, etc.) works correctly for all OAuth providers
        // ========================================
        if (Platform.OS === 'android') {
          log.log('🤖 Android: Opening OAuth in external browser');

          // Open OAuth URL in external browser
          await Linking.openURL(authUrl);

          // Wait for the app to return from browser and check for session
          // The deep link handler in _layout.tsx will process the callback
          log.log('⏳ Android: Waiting for OAuth callback...');

          return new Promise((resolve) => {
            let hasResolved = false;
            let checkingActive = false;
            let appStateSubscription: ReturnType<typeof AppState.addEventListener> | null = null;
            let focusSubscription: ReturnType<typeof AppState.addEventListener> | null = null;

            const cleanup = () => {
              clearTimeout(timeout);
              appStateSubscription?.remove();
              appStateSubscription = null;
              focusSubscription?.remove();
              focusSubscription = null;
              androidOAuthCleanupRef.current = null;
              oauthSessionActiveRef.current = false;
            };

            const finish = (
              result:
                | { success: true; data: Session }
                | { success: false; error: { message: string } }
            ) => {
              if (hasResolved) return;
              hasResolved = true;
              cleanup();
              setAuthState((prev) => ({ ...prev, isLoading: false }));
              resolve(result);
            };

            // Timeout after 2 minutes
            const timeout = setTimeout(() => {
              if (!hasResolved) {
                log.log('❌ Android: OAuth timeout');
                disarmOAuthAdmission();
                finish({
                  success: false,
                  error: { message: 'Authentication timed out. Please try again.' },
                });
              }
            }, 120000);

            androidOAuthCleanupRef.current = () => {
              if (!hasResolved) {
                hasResolved = true;
                cleanup();
                disarmOAuthAdmission();
                resolve({
                  success: false,
                  error: { message: 'Authentication was cancelled.' },
                });
              }
            };

            const readSessionSafe = async (): Promise<Session | null> => {
              try {
                const {
                  data: { session },
                } = await supabase.auth.getSession();
                return session;
              } catch (sessionErr) {
                log.warn('⚠️ Android: getSession failed during OAuth return:', sessionErr);
                return null;
              }
            };

            const checkSessionOnReturn = async () => {
              if (hasResolved || checkingActive) return;
              checkingActive = true;
              try {
                // Give deep link handler time to receive the intent, then wait
                // for any in-flight code/token exchange so slow networks never
                // race this check or disarm `oauth-admission`.
                await new Promise((r) => setTimeout(r, 1500));
                if (hasResolved) return;
                await waitForAuthCallbackExchange();
                if (hasResolved) return;

                // Check if session was set by deep link handler in _layout.tsx
                const session = await readSessionSafe();
                if (hasResolved) return;

                if (session) {
                  log.log('✅ Android: Session found - OAuth successful:', session.user?.email);

                  // Immediately invalidate React Query cache to fetch fresh account state
                  log.log('🔄 Invalidating cache to fetch fresh account state');
                  queryClient.invalidateQueries({ queryKey: ['account-state'] });

                  finish({ success: true, data: session });
                  return;
                }

                // Wait a bit more in case the deep link intent arrived late.
                await new Promise((r) => setTimeout(r, 1000));
                if (hasResolved) return;
                while (isAuthCallbackExchanging()) {
                  await waitForAuthCallbackExchange();
                  if (hasResolved) return;
                }

                const retrySession = await readSessionSafe();
                if (hasResolved) return;

                if (retrySession) {
                  log.log('✅ Android: Session found on retry - OAuth successful');

                  // Immediately invalidate React Query cache to fetch fresh account state
                  log.log('🔄 Invalidating cache to fetch fresh account state');
                  queryClient.invalidateQueries({ queryKey: ['account-state'] });

                  finish({ success: true, data: retrySession });
                } else {
                  log.log('❌ Android: No session after returning from browser');
                  disarmOAuthAdmission();
                  finish({
                    success: false,
                    error: { message: 'Authentication was not completed. Please try again.' },
                  });
                }
              } finally {
                checkingActive = false;
              }
            };

            const handleAppStateChange = (nextAppState: AppStateStatus) => {
              log.log('📱 Android: AppState changed to:', nextAppState);
              if (nextAppState === 'active') void checkSessionOnReturn();
            };

            appStateSubscription = AppState.addEventListener('change', handleAppStateChange);
            // Also fires when Android's browser chooser dialog is dismissed
            // without the activity ever leaving `active`.
            focusSubscription = AppState.addEventListener('focus', () => {
              void checkSessionOnReturn();
            });
          });
        }

        // ========================================
        // iOS: Use WebBrowser.openAuthSessionAsync
        // ASWebAuthenticationSession works perfectly with custom URL schemes
        // ========================================
        log.log('🍎 iOS: Opening OAuth in auth session');

        await WebBrowser.maybeCompleteAuthSession();
        await new Promise((resolve) => setTimeout(resolve, 100));

        const result = await WebBrowser.openAuthSessionAsync(authUrl, redirectTo, {
          preferEphemeralSession: prefersEphemeralAuthSession(provider),
          showInRecents: true,
        });

        log.log('📊 WebBrowser result type:', result.type);

        if (result.type === 'success' && result.url) {
          const url = result.url;
          log.log('✅ OAuth redirect received:', redactAuthUrl(url));

          if (isExpectedAuthCallbackUrl(url)) {
            const callbackError = readCallbackError(url);
            if (callbackError) {
              const errorMessage =
                callbackError.errorDescription ??
                (callbackError.error === 'access_denied'
                  ? 'Authentication was denied. Please try again.'
                  : 'Authentication failed. Please try again.');
              log.warn('⚠️ OAuth callback returned error:', callbackError.error);
              const errObj = { message: errorMessage };
              setError(errObj);
              setAuthState((prev) => ({ ...prev, isLoading: false }));
              oauthSessionActiveRef.current = false;
              disarmOAuthAdmission();
              return { success: false, error: errObj };
            }
          }

          const callbackState = extractAuthCallbackState(url);
          const callback = isExpectedAuthCallbackUrl(url)
            ? await consumeAuthCallbackPkce(callbackState)
            : { ok: false, admission: false, codeVerifier: null };
          if (!callback.ok) {
            const stateError = {
              message: 'Invalid authentication callback. Please try signing in again.',
            };
            log.warn('⚠️ OAuth callback rejected: invalid redirect or state');
            setError(stateError);
            setAuthState((prev) => ({ ...prev, isLoading: false }));
            oauthSessionActiveRef.current = false;
            disarmOAuthAdmission();
            return { success: false, error: stateError };
          }

          const handoffCode = readMobileHandoffCode(url);
          if (handoffCode) {
            if (!callback.codeVerifier) {
              const stateError = { message: 'Invalid authentication callback. Please try signing in again.' };
              log.warn('⚠️ OAuth callback rejected: missing PKCE verifier');
              setError(stateError);
              setAuthState((prev) => ({ ...prev, isLoading: false }));
              oauthSessionActiveRef.current = false;
              disarmOAuthAdmission();
              return { success: false, error: stateError };
            }
            log.log('✅ One-time mobile handoff code received, exchanging for session');

            // A verified web handoff may admit a newly created account
            // (mirrors the deep-link handler in app/_layout.tsx).
            if (isMobileRegistrationHandoffUrl(url)) {
              await grantWebRegistrationHandoff();
            }

            const exchanged = await exchangeMobileHandoff({
              apiUrl: API_URL,
              code: handoffCode,
              codeVerifier: callback.codeVerifier,
              state: callbackState ?? '',
            });
            if (!exchanged.session) {
              const sessionError = exchanged.error ?? { message: 'Could not finish signing in.' };
              await clearWebRegistrationHandoff();
              log.error('❌ Session error:', sessionError.message);
              setError({ message: sessionError.message });
              setAuthState((prev) => ({ ...prev, isLoading: false }));
              oauthSessionActiveRef.current = false;
              disarmOAuthAdmission();
              return { success: false, error: sessionError };
            }

            const { data: sessionData, error: sessionError } =
              await supabase.auth.setSession(exchanged.session);
            if (sessionError) {
              await clearWebRegistrationHandoff();
              log.error('❌ Session error:', sessionError.message);
              setError({ message: sessionError.message });
              setAuthState((prev) => ({ ...prev, isLoading: false }));
              oauthSessionActiveRef.current = false;
              disarmOAuthAdmission();
              return { success: false, error: sessionError };
            }

            log.log('✅ OAuth sign in successful');
            log.log('🔄 Invalidating cache to fetch fresh account state');
            queryClient.invalidateQueries({ queryKey: ['account-state'] });

            setAuthState((prev) => ({ ...prev, isLoading: false }));
            oauthSessionActiveRef.current = false;
            return { success: true, data: sessionData };
          }

          // Check for code in query params (PKCE flow)
          const urlObj = new URL(url);
          const code = urlObj.searchParams.get('code');

          if (code) {
            log.log('✅ OAuth code received, exchanging for session');

            // A verified web handoff may admit a newly created account
            // (mirrors the implicit branch above and app/_layout.tsx).
            if (isMobileRegistrationHandoffUrl(url)) {
              await grantWebRegistrationHandoff();
            }

            const { data: sessionData, error: sessionError } =
              await supabase.auth.exchangeCodeForSession(code);

            if (sessionError) {
              await clearWebRegistrationHandoff();
              log.error('❌ Session exchange error:', sessionError.message);
              setError({ message: sessionError.message });
              setAuthState((prev) => ({ ...prev, isLoading: false }));
              oauthSessionActiveRef.current = false;
              disarmOAuthAdmission();
              return { success: false, error: sessionError };
            }

            log.log('✅ OAuth sign in successful');

            // Immediately invalidate React Query cache to fetch fresh account state
            log.log('🔄 Invalidating cache to fetch fresh account state');
            queryClient.invalidateQueries({ queryKey: ['account-state'] });

            setAuthState((prev) => ({ ...prev, isLoading: false }));
            oauthSessionActiveRef.current = false;
            return { success: true, data: sessionData };
          }
        } else if (result.type === 'cancel' || result.type === 'dismiss') {
          log.log('⚠️ OAuth cancelled/dismissed by user');
          setAuthState((prev) => ({ ...prev, isLoading: false }));
          oauthSessionActiveRef.current = false;
          disarmOAuthAdmission();
          return { success: false, error: { message: 'Sign in cancelled' } };
        }

        log.log('❌ OAuth failed - unexpected result type:', result.type);
        setAuthState((prev) => ({ ...prev, isLoading: false }));
        oauthSessionActiveRef.current = false;
        disarmOAuthAdmission();
        return { success: false, error: { message: 'Authentication failed' } };
      } catch (sessionErr: any) {
        // Reset session flag on error within try block
        oauthSessionActiveRef.current = false;
        disarmOAuthAdmission();
        throw sessionErr;
      }
    } catch (err: any) {
      log.error('❌ OAuth exception:', err);

      // Reset session flag on error
      oauthSessionActiveRef.current = false;
      disarmOAuthAdmission();

      // Handle specific WebBrowser auth session error
      if (err.message?.includes('invalid state') || err.message?.includes('redirect handler')) {
        log.warn('⚠️ WebBrowser auth session conflict, attempting cleanup...');
        try {
          await WebBrowser.maybeCompleteAuthSession();
          await new Promise((resolve) => setTimeout(resolve, 200));
        } catch (cleanupError) {
          log.warn('⚠️ Cleanup attempt failed:', cleanupError);
        }
      }

      const error = { message: err.message || 'An unexpected error occurred' };
      setError(error);
      setAuthState((prev) => ({ ...prev, isLoading: false }));
      return { success: false, error };
    }
  }, [queryClient]);

  /**
   * Sign in with magic link (passwordless)
   * Auto-creates account if it doesn't exist
   * Uses kortix:// deep link - works when app is installed
   */
  const signInWithMagicLink = useCallback(
    async ({ email, acceptedTerms }: { email: string; acceptedTerms?: boolean }) => {
      try {
        log.log('🎯 Magic link sign in request:', email);
        analytics.authStarted('email');
        setError(null);

        // The email carries the link only: it opens the app signed in.
        const emailRedirectTo = await createAuthCallbackRedirect(
          { terms_accepted: acceptedTerms ? 'true' : undefined },
          { ttlMs: EMAIL_LINK_STATE_TTL_MS },
        );

        log.log('📱 Magic link redirect URL:', emailRedirectTo);

        const { error: magicLinkError, data } = await supabase.auth.signInWithOtp({
          email: email.trim().toLowerCase(),
          options: {
            emailRedirectTo,
            shouldCreateUser: false, // Login only — new accounts are created on the web
          },
        });

        // Only a redirect-related error gets the redirect hint. A network
        // failure ("Network request timed out") used to be logged as a rejected
        // redirect, which pointed debugging at the wrong layer.
        if (magicLinkError && /redirect/i.test(magicLinkError.message)) {
          log.error('❌ Supabase rejected redirect URL:', {
            message: magicLinkError.message,
            status: magicLinkError.status,
            attemptedUrl: emailRedirectTo,
            hint: 'Add kortix://** to Auth → Redirect URLs (local: supabase/config.toml additional_redirect_urls)',
          });
        }

        if (magicLinkError) {
          log.error('❌ Magic link error:', magicLinkError.message);
          setError({ message: magicLinkError.message });
          return { success: false, error: magicLinkError };
        }

        // If user accepted terms and magic link was sent, update metadata after successful auth
        // Note: This will be handled when the user clicks the magic link and signs in
        // For now, we store it in the signup data which will be saved when account is created

        log.log('✅ Magic link email sent');
        return { success: true };
      } catch (err: any) {
        log.error('❌ Magic link exception:', err);
        const error = { message: err.message || 'An unexpected error occurred' };
        setError(error);
        return { success: false, error };
      }
    },
    []
  );

  /**
   * Request password reset email
   */
  const resetPassword = useCallback(async ({ email }: PasswordResetRequest) => {
    try {
      log.log('🎯 Password reset request:', email);
      setError(null);

      const redirectTo = await createAuthCallbackRedirect(
        { type: 'recovery' },
        { ttlMs: EMAIL_LINK_STATE_TTL_MS },
      );

      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo,
      });

      if (resetError) {
        log.error('❌ Password reset error:', resetError.message);
        setError({ message: resetError.message });
        return { success: false, error: resetError };
      }

      log.log('✅ Password reset email sent');
      return { success: true };
    } catch (err: any) {
      log.error('❌ Password reset exception:', err);
      const error = { message: err.message || 'An unexpected error occurred' };
      setError(error);
      return { success: false, error };
    }
  }, []);

  const updatePassword = useCallback(async (newPassword: string) => {
    try {
      log.log('🎯 Password update attempt');
      setError(null);

      const { error: updateError } = await supabase.auth.updateUser({
        password: newPassword,
      });

      if (updateError) {
        log.error('❌ Password update error:', updateError.message);
        setError({ message: updateError.message });
        return { success: false, error: updateError };
      }

      log.log('✅ Password updated successfully');
      setPasswordRecoveryRequired(false);
      return { success: true };
    } catch (err: any) {
      log.error('❌ Password update exception:', err);
      const error = { message: err.message || 'An unexpected error occurred' };
      setError(error);
      return { success: false, error };
    }
  }, []);

  /**
   * Sign out - Best practice implementation
   *
   * 1. Signs out this device only (scope local): web and other installs
   *    stay signed in.
   * 2. Clears every AsyncStorage key except device preferences (theme,
   *    language, onboarding cache — see lib/auth/sign-out-keys), including the
   *    Supabase session keys as a failsafe
   * 3. Forces React state update
   *
   * Note: Onboarding status is stored in user_metadata (backend), so it persists
   * across devices and logins. AsyncStorage cache is kept for faster checks.
   *
   * Always succeeds from UI perspective to prevent stuck states
   */
  const signOut = useCallback(async () => {
    // Prevent multiple simultaneous sign out attempts
    if (isSigningOut) {
      log.log('⚠️ Sign out already in progress, ignoring duplicate call');
      return { success: false, error: { message: 'Sign out already in progress' } };
    }

    const clearUserStorage = async () => {
      await clearStoredSession(SUPABASE_AUTH_STORAGE_KEY);
      try {
        const keys = keysToClear(await AsyncStorage.getAllKeys());
        if (keys.length > 0) {
          log.log(`🧹 Clearing ${keys.length} storage keys`);
          await AsyncStorage.multiRemove(keys);
        }
        log.log('✅ Storage cleared (device preferences kept)');
      } catch (error) {
        log.warn('⚠️  Failed to clear storage:', error);
      }
    };

    // Runs after storage is cleared.
    const forceSignOutState = () => {
      // Drop any in-flight stored-session read so it cannot restore the state.
      authSeqRef.current += 1;
      authResolvedRef.current = true;
      resetUserStores();
      setLoggerUserId(null); // Clear logger user ID
      setAuthState({
        user: null,
        isLoading: false,
        isAuthenticated: false,
        mfaRequired: false,
      });
      setPasswordRecoveryRequired(false);
      setError(null);
    };

    try {
      log.log('🎯 Sign out initiated');
      setIsSigningOut(true);
      // The SIGNED_OUT this causes is expected: no "session ended" dialog.
      sessionExpiry.disarm();
      // Stop the persisted query cache and forget this user's copy first: the
      // query client clear below would otherwise schedule one more write.
      await queryCachePersistence.release();
      await releaseSavedCopies();
      if (authState.user?.id) await releaseDictation(authState.user.id);
      const { settleDictationDraftWrites } =
        require('@/stores/composer-draft-store') as typeof import('@/stores/composer-draft-store');
      await settleDictationDraftWrites();
      // Every kept clip goes: an ended login has already set `user` to null here.
      await removeAllClips();

      // Delete this device's push token row while the auth token still works.
      // Bounded (3 s) and never throws: sign-out does not wait on it failing.
      await unregisterPushOnSignOut();

      const signOutError = await signOutThisDevice(supabase.auth);
      if (signOutError) log.warn('⚠️  Sign out returned an error:', signOutError);

      await clearUserStorage();

      log.log('🗑️  Clearing React Query cache...');
      queryClient.clear();
      log.log('✅ React Query cache cleared');

      forceSignOutState();

      log.log('✅ Sign out completed successfully - all data cleared');
      setIsSigningOut(false);
      return { success: true };
    } catch (error: any) {
      log.error('❌ Sign out exception:', error);

      await clearUserStorage();
      queryClient.clear();
      forceSignOutState();

      log.log('✅ Sign out completed (with errors handled) - all data cleared');
      setIsSigningOut(false);
      return { success: true };
    }
  }, [queryClient, isSigningOut, authState.user?.id]);

  /** Enterprise SSO for the email's domain (self-hosted instances; see app/auth/email.tsx). */
  const signInWithSSO = useCallback(
    (email: string) => signInWithOAuth('sso', email.trim().toLowerCase()),
    [signInWithOAuth]
  );

  const clearOauthRejection = useCallback(() => setOauthRejection(null), []);

  /**
   * Completes the TOTP step-up with the verified TOTP factor. On success
   * auth-js stores the aal2 session and emits MFA_CHALLENGE_VERIFIED, which
   * clears `mfaRequired`. Returns the error's `code` only (a wrong code is
   * `mfa_verification_failed`; the screen localizes by it), or null. Never throws.
   */
  const verifyTotp = useCallback(
    async (code: string): Promise<{ code?: string } | null> => {
      try {
        // An expired token refreshes here; offline that returns the error, not a session.
        const {
          data: { session },
          error: sessionError,
        } = await supabase.auth.getSession();
        if (sessionError) return { code: sessionError.code };
        const factor = session ? verifiedTotpFactor(session.user) : undefined;
        if (!factor) return {};
        const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({
          factorId: factor.id,
          code,
        });
        return verifyError ? { code: verifyError.code } : null;
      } catch {
        return {};
      }
    },
    []
  );

  // Stable identity: AuthProvider passes this object as the context value, and
  // a fresh object every render re-renders every consumer.
  return useMemo(
    () => ({
      ...authState,
      passwordRecoveryRequired,
      beginPasswordRecovery,
      clearPasswordRecovery,
      error,
      oauthRejection,
      clearOauthRejection,
      isSigningOut,
      signIn,
      signUp,
      signInWithOAuth,
      signInWithSSO,
      signInWithMagicLink,
      resetPassword,
      updatePassword,
      signOut,
      verifyTotp,
    }),
    [
      authState,
      passwordRecoveryRequired,
      beginPasswordRecovery,
      clearPasswordRecovery,
      error,
      oauthRejection,
      clearOauthRejection,
      isSigningOut,
      signIn,
      signUp,
      signInWithOAuth,
      signInWithSSO,
      signInWithMagicLink,
      resetPassword,
      updatePassword,
      signOut,
      verifyTotp,
    ]
  );
}
