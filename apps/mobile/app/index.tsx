/**
 * Start screen — the door into the app (mirror of web's /projects/start).
 *
 * Signed out → /auth. Signed in → the workspace the user had open last, else
 * the first workspace (lib/projects/landing.ts), opened with `router.replace`
 * so no screen sits under it and back can never leave it. A workspace is a
 * project and its account; the workspace id is the `project_id`. With no
 * workspace anywhere (a new user has 0 accounts: Workspaces D3, no account
 * at sign-up): `/new`, the create-or-join screen. A user who still holds an
 * empty account sees the upgrade screen once first (`/welcome`). Never an
 * empty list (`startDestination`, lib/onboarding/onboarding.ts; COR-161).
 *
 * The last project opens at once: no request runs first. This user's lists
 * from the last run are restored before it routes (lib/query/query-cache), so
 * the project renders them in its first frame and refetches them. The server's
 * lists confirm the project in the background (`confirmProject`); one no
 * account lists any more is forgotten and this screen resolves again.
 *
 * Invites (KRTX-1731): an invite link opened before sign-in opens first
 * (`takeInviteLink`). With no last project, a pending invite opens before any
 * project (`startDestination`): a project invite stays pending until it is
 * accepted, so the invitee would otherwise land in an empty account. The last
 * project still opens with no request; the switcher sheet lists invites.
 *
 * Every automatic "take me into the app" redirect (sign-in, a back button with
 * no history, leaving an account) replaces to `/` so it lands here. With no
 * last project, a failed request falls back to the lists this device kept; with
 * none kept it retries twice, then shows why (lib/projects/start-failure.ts)
 * and three ways forward: Try again, All workspaces, Sign out. An ended session
 * leads with Sign in again. The screen is never a dead end.
 */

import * as React from 'react';
import { ScrollView, View } from 'react-native';
import { Stack, useRouter, type Href } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';

import { KortixBrandLoader } from '@/components/kortix/kortix-loader';
import { Button } from '@/components/ui/button';
import { Text } from '@/components/ui/text';
import { useAuthContext } from '@/contexts/AuthContext';
import { useLanguage } from '@/contexts/LanguageContext';
import { useSignOutAndRoute } from '@/hooks/useSignOutAndRoute';
import { log } from '@/lib/logger';
import { projectKeys } from '@/lib/projects/hooks';
import { listMyAccountInvites, type MyAccountInvite } from '@/lib/accounts/accounts-client';
import { inviteKeys } from '@/lib/invites/hooks';
import { inviteHref, skippedInvites, takeInviteLink } from '@/lib/invites/invite-landing';
import { probeEffectivePermission } from '@kortix/sdk';
import { permissionProbeKey } from '@kortix/sdk/react';
import { confirmProject, fetchAccounts, fetchProjects } from '@/lib/projects/confirm-project';
import {
  freshOrCached,
  resolveLandingProject,
  type CreateVerdicts,
} from '@/lib/projects/landing';
import {
  classifyStartFailure,
  startFailureCopy,
  type StartFailure,
} from '@/lib/projects/start-failure';
import type { KortixAccount, KortixProject } from '@/lib/projects/projects-client';
import { onboardingAccountId, startDestination } from '@/lib/onboarding/onboarding';
import { queryCachePersistence } from '@/lib/query/query-cache';
import { withDeadline } from '@/lib/utils/with-deadline';
import { useCurrentAccountStore } from '@/stores/current-account-store';
import { useLastProjectStore } from '@/stores/last-project-store';
import { useOnboardingStore } from '@/stores/onboarding-store';
import { useBootStore } from '@/stores/boot-store';

/** Delays before the second and third resolve attempts. */
const RETRY_DELAY_MS = [400, 1200];

/** Upper bound on AsyncStorage hydration and query-cache bind before routing proceeds. */
const STORAGE_HYDRATION_DEADLINE_MS = 2_000;

interface PersistedStore {
  persist: {
    hasHydrated: () => boolean;
    onFinishHydration: (listener: () => void) => () => void;
  };
}

/** Resolve once a persisted zustand store has read AsyncStorage. */
function whenHydrated(store: PersistedStore): Promise<void> {
  if (store.persist.hasHydrated()) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = store.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

/** Per account: may the caller create a project (`project.create`)? A failed probe is no. */
async function fetchCreateVerdicts(
  queryClient: QueryClient,
  accounts: KortixAccount[],
  userId: string
): Promise<CreateVerdicts> {
  const entries = await Promise.all(
    accounts.map(async (account) => {
      const allowed = await queryClient
        .fetchQuery({
          queryKey: permissionProbeKey(account.account_id, userId, 'project.create'),
          queryFn: () => probeEffectivePermission(account.account_id, userId, { action: 'project.create' }),
          staleTime: 5 * 60_000,
          retry: false,
        })
        .then((verdict) => verdict.allowed === true)
        .catch(() => false);
      return [account.account_id, allowed] as const;
    })
  );
  return Object.fromEntries(entries);
}

/** The caller's pending invites. A failed list is none: an invite never blocks the start (web `/projects/start`). */
function fetchMyInvites(queryClient: QueryClient): Promise<MyAccountInvite[]> {
  return queryClient
    .fetchQuery({ queryKey: inviteKeys.mine, queryFn: () => listMyAccountInvites(), retry: false })
    .catch(() => []);
}

export default function StartScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();
  const {
    user,
    isAuthenticated,
    mfaRequired,
    passwordRecoveryRequired,
    isLoading: authLoading,
  } = useAuthContext();
  const userId = user?.id ?? null;
  const { t } = useLanguage();
  const [failure, setFailure] = React.useState<StartFailure | null>(null);
  const { signingOut, signOutAndRoute: handleSignOut } = useSignOutAndRoute();
  // Bumped by Try again to re-run the resolve.
  const [attempt, setAttempt] = React.useState(0);
  // At launch the native splash covers this screen until it redirects or
  // shows a failure (KRTX-244): the loader draws only once the splash is
  // gone (a later visit, or the splash safety timeout), so it never slides
  // out under the destination as a second loader.
  const splashHidden = useBootStore((s) => s.splashHidden);

  React.useEffect(() => {
    if (failure) useBootStore.getState().settleLanding();
  }, [failure]);

  React.useEffect(() => {
    if (authLoading) return;
    if (!isAuthenticated) {
      log.log('🚀 → /auth (not authenticated)');
      router.replace('/auth');
      return;
    }
    // A session that owes a TOTP code reaches nothing else, no fetch included.
    if (mfaRequired) {
      log.log('🚀 → /auth/mfa (TOTP code required)');
      router.replace('/auth/mfa');
      return;
    }
    // A password recovery session sets a new password before entering the app.
    if (passwordRecoveryRequired) {
      log.log('🚀 → /auth/reset-password (password recovery required)');
      router.replace('/auth/reset-password' as Href);
      return;
    }
    // The last project is stored per user: wait for the user id.
    if (!userId) return;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const run = async (tries: number) => {
      try {
        await Promise.all([
          withDeadline(whenHydrated(useLastProjectStore), STORAGE_HYDRATION_DEADLINE_MS, undefined),
          withDeadline(whenHydrated(useCurrentAccountStore), STORAGE_HYDRATION_DEADLINE_MS, undefined),
          withDeadline(whenHydrated(useOnboardingStore), STORAGE_HYDRATION_DEADLINE_MS, undefined),
          // This user's last lists (accounts, projects, sessions) are in the
          // query cache before the first screen renders (lib/query/query-cache).
          withDeadline(
            queryCachePersistence.bind(queryClient, userId).catch(() => undefined),
            STORAGE_HYDRATION_DEADLINE_MS,
            undefined
          ),
        ]);
        if (cancelled) return;

        // An invite link opened before sign-in (app/+native-intent.ts).
        const inviteLink = takeInviteLink();
        if (inviteLink) {
          log.log(`🚀 → /invites/${inviteLink} (invite link)`);
          router.replace(inviteHref(inviteLink));
          return;
        }

        // The last project opens now; the server confirms it in the background.
        const lastProjectId = useLastProjectStore.getState().byUser[userId] ?? null;
        if (lastProjectId) {
          log.log(`🚀 → /projects/${lastProjectId} (last project, confirmed in the background)`);
          router.replace(`/projects/${lastProjectId}`);
          void confirmProject({ queryClient, router, userId, projectId: lastProjectId });
          return;
        }

        // No last project: resolve one. A failed request falls back to the
        // lists this device kept; the failure screen shows only with none.
        const accounts = await freshOrCached(
          () => fetchAccounts(queryClient),
          () => queryClient.getQueryData<KortixAccount[]>(projectKeys.accounts)
        );
        if (cancelled) return;
        // Invites after accounts: the account list claims workspace invites,
        // so the pending list holds only what still needs an answer.
        const [resolution, invites] = await Promise.all([
          resolveLandingProject({
            accounts,
            selectedAccountId: useCurrentAccountStore.getState().selectedAccountId,
            lastProjectId: null,
            listProjects: (accountId) =>
              freshOrCached(
                () => fetchProjects(queryClient, accountId),
                () => queryClient.getQueryData<KortixProject[]>(projectKeys.projects(accountId))
              ),
          }),
          fetchMyInvites(queryClient),
        ]);
        if (cancelled) return;

        const destination = startDestination(
          resolution,
          !!useOnboardingStore.getState().upgradeSeenByUser[userId],
          invites,
          skippedInvites,
          accounts.length
        );
        if (destination.kind === 'invite') {
          log.log(`🚀 → /invites/${destination.inviteId} (pending invite)`);
          router.replace(inviteHref(destination.inviteId));
          return;
        }
        if (destination.kind === 'project') {
          // Every account-scoped surface agrees with where the user landed.
          useCurrentAccountStore.getState().setSelectedAccountId(destination.accountId);
          log.log(`🚀 → /projects/${destination.projectId} (first project)`);
          router.replace(`/projects/${destination.projectId}`);
          return;
        }
        // No workspace: the upgrade screen shows the plan of the account the
        // user already holds (none for a new user: `/new` at once).
        const createVerdicts = await fetchCreateVerdicts(queryClient, accounts, userId);
        if (cancelled) return;
        const accountId = onboardingAccountId(
          accounts,
          useCurrentAccountStore.getState().selectedAccountId,
          createVerdicts
        );
        useCurrentAccountStore.getState().setSelectedAccountId(accountId);
        if (destination.kind === 'welcome') {
          log.log('🚀 → /welcome (no workspace, upgrade screen not seen)');
          router.replace('/welcome');
        } else {
          log.log('🚀 → /new (no workspace: create or join)');
          router.replace('/new');
        }
      } catch (err) {
        if (cancelled) return;
        const delay = RETRY_DELAY_MS[tries];
        if (delay !== undefined) {
          clearTimeout(retryTimer);
          retryTimer = setTimeout(() => void run(tries + 1), delay);
          return;
        }
        log.error(
          '❌ [start] could not resolve a project to open:',
          err instanceof Error ? err.message : err
        );
        setFailure(classifyStartFailure(err));
      }
    };

    setFailure(null);
    void run(0);

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
    };
  }, [authLoading, isAuthenticated, mfaRequired, passwordRecoveryRequired, userId, attempt, queryClient, router]);

  const fallback = failure ? startFailureCopy(failure) : null;
  const copy =
    failure && fallback
      ? {
          title: t(`workspace.startFailure.${failure}Title`, fallback.title),
          body: t(`workspace.startFailure.${failure}Body`, fallback.body),
        }
      : null;
  const sessionEnded = failure === 'session';

  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      {copy ? (
        <ScrollView
          className="flex-1 bg-background"
          bounces={false}
          showsVerticalScrollIndicator={false}
          contentContainerStyle={{
            flexGrow: 1,
            alignItems: 'center',
            justifyContent: 'center',
            paddingHorizontal: 32,
            paddingTop: insets.top + 24,
            paddingBottom: insets.bottom + 24,
          }}>
          <View className="w-full max-w-xs items-center">
            <Text variant="large" className="text-center">
              {copy.title}
            </Text>
            <Text variant="muted" className="mt-2 text-center">
              {copy.body}
            </Text>
            <View className="mt-6 w-full gap-2">
              {sessionEnded ? (
                <Button size="lg" className="rounded-full" disabled={signingOut} onPress={handleSignOut}>
                  <Text>{t('workspace.startFailure.signInAgain', 'Sign in again')}</Text>
                </Button>
              ) : (
                <>
                  <Button size="lg" className="rounded-full" onPress={() => setAttempt((n) => n + 1)}>
                    <Text>{t('common.retry', 'Try again')}</Text>
                  </Button>
                  <Button
                    size="lg"
                    variant="secondary"
                    className="rounded-full"
                    onPress={() => router.replace('/projects')}
                  >
                    <Text>{t('workspace.allWorkspaces', 'All workspaces')}</Text>
                  </Button>
                  <Button
                    size="lg"
                    variant="ghost"
                    className="rounded-full"
                    disabled={signingOut}
                    onPress={handleSignOut}
                  >
                    <Text>{t('auth.signOut', 'Sign out')}</Text>
                  </Button>
                </>
              )}
            </View>
          </View>
        </ScrollView>
      ) : (
        <View className="flex-1 items-center justify-center bg-background px-8">
          {splashHidden ? <KortixBrandLoader /> : null}
        </View>
      )}
    </>
  );
}
