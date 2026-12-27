'use client';

import { getAccountState, listWorkspaces } from '@kortix/sdk';
import { qk } from '@kortix/sdk/react';
import { uiRoutes } from '@kortix/ui';
import { Button } from '@kortix/ui/button';
import { accountStateKeys, invalidateAccountState } from '@kortix/ui/internal/billing/index';
import { useComposerPrefillStore } from '@kortix/ui/internal/stores/composer-prefill-store';
import { firstChatHref, useFirstChatStore } from '@kortix/ui/internal/stores/first-chat-store';
import { KortixLogo } from '@kortix/ui/kortix-logo';
import Loading from '@kortix/ui/loading';
import { errorToast, infoToast, successToast } from '@kortix/ui/toast';
import { useQueryClient } from '@tanstack/react-query';
import dynamic from 'next/dynamic';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';

import { refreshModelAvailability, stripParam } from '@/features/billing/billing-return';
import { useAuth } from '@/features/providers/auth-provider';
import { forgetOnboardingDraft, sendHeldInvites } from '@kortix/ui/workspace/home/onboarding-draft';
import { forgetSignupChannel } from '@kortix/ui/workspace/home/workspace-onboarding-steps';
import { useTranslations } from '@/i18n/use-translations';
import { signupChatKickoff } from '@/features/workspace/signup-chat/kickoff';
import { heardFromLeft, useSignupChatStore } from '@/features/workspace/signup-chat/signup-chat-store';
import { fireConfetti } from '@/lib/confetti';
import { track } from '@/lib/track';
import {
  SIGNUP_TRIAL_CANCELED_PARAM,
  SIGNUP_TRIAL_PARAM,
  SIGNUP_TRIAL_RESUME_PARAM,
  TRIAL_REMINDER_PARAM,
  openSignupTrialCheckout,
  readySignupTrialWorkspace,
  waitForTrialStart,
} from './signup-trial';

const HeardFromQuestion = dynamic(
  () => import('@/features/workspace/signup-chat/heard-from-question').then((module) => module.HeardFromQuestion),
  { ssr: false },
);

/** What the return shows over the held workspace page. */
type Screen = 'setting_up' | 'heard_from' | 'pending' | 'failed' | 'offer' | 'resuming' | null;

/**
 * Back from the signup trial's Checkout, on `/workspaces/<id>` (KRTX-5516).
 *
 * `?signup_trial=<account>`: confetti, and "Setting up your workspace" over
 * the page. Once the server has the trial, the workspace is ready
 * (`readySignupTrialWorkspace`) and the teammates named in the setup are
 * invited. On its first visit it opens on its first chat, which starts the
 * onboarding by itself (KRTX-5732); a workspace already onboarded (a reopened
 * Checkout return, the left-Checkout path below) opens on its home, and
 * nothing is sent. `ProjectAccessBoundary` holds its pending frame while the
 * marker is in the URL; the marker goes only once the workspace is ready, so
 * a reload tries again. A trial that has not arrived or a setup that failed
 * shows Try again in place: the person is never left on a bare loader.
 *
 * `?signup_trial_canceled=<account>`: the Checkout was left, nothing started.
 * A workspace still in its setup shows that setup again, on the step that
 * opened the Checkout, and a toast says nothing was charged. One already
 * onboarded opens on its home, and the toast offers the trial again. A first
 * workspace with no repository (a Checkout opened before 2026-12-14) is hidden
 * until it pays, so the offer stays on screen instead.
 *
 * `?signup_trial_resume=<account>`: the trial Checkout opens at once. A
 * surface with no model to run links here (`useSignupTrialOffer`, the CLI), and
 * so does the button of a reminder email (the Checkout was left without a
 * card), which adds `trial_reminder=<step>`: only that click is counted
 * (`trial_reminder_clicked`). With no trial to start (the card is in, the trial is off) the
 * markers go and the workspace opens as usual.
 * Mount once, app-wide, inside Suspense (it reads search params).
 */
export function SignupTrialReturnWatcher() {
  const t = useTranslations('signupTrial');
  const tFirstChat = useTranslations('firstChat');
  const tKickoff = useTranslations('signupChat.kickoff');
  const tCommon = useTranslations('hardcodedUi.i18nComplete');
  const { signOut } = useAuth();
  const searchParams = useSearchParams();
  const params = useParams<{ id?: string }>();
  const router = useRouter();
  const queryClient = useQueryClient();
  const handled = useRef<string | null>(null);
  const [screen, setScreen] = useState<Screen>(null);
  const [starting, setStarting] = useState(false);
  const heardFromDone = useRef(() => {});

  const routeId = params?.id;
  const started = searchParams.get(SIGNUP_TRIAL_PARAM);
  const canceled = searchParams.get(SIGNUP_TRIAL_CANCELED_PARAM);
  const resumed = searchParams.get(SIGNUP_TRIAL_RESUME_PARAM);
  const reminderStep = Number(searchParams.get(TRIAL_REMINDER_PARAM)) || 0;
  const accountId = started ?? canceled ?? resumed;

  const finishStarted = useCallback(
    async (account: string, route: string) => {
      // The onboarding chat's last question, for a person who went to the card
      // before it: asked while the trial arrives. The setup waits for the
      // answer, so a reload asks again and the first chat still starts.
      const asked = heardFromLeft(route)
        ? new Promise<void>((resolve) => {
            heardFromDone.current = () => {
              setScreen('setting_up');
              resolve();
            };
            setScreen('heard_from');
          })
        : setScreen('setting_up');
      const [arrived] = await Promise.all([waitForTrialStart(account), asked]);
      if (!arrived) {
        setScreen('pending');
        return;
      }
      const ready = await readySignupTrialWorkspace(account);
      if (!ready) {
        setScreen('failed');
        return;
      }
      const { projectId, firstVisit } = ready;
      void sendHeldInvites(projectId).then((refused) => {
        if (refused.length > 0) errorToast(t('invitesFailed', { emails: refused.join(', ') }));
      });
      forgetOnboardingDraft(projectId);
      forgetSignupChannel();
      // The page may still hold the account from before the card (the card form
      // in the onboarding chat loads no new page): read it before the page sees
      // an onboarded workspace, or it offers a plan to someone on the trial.
      const state = await getAccountState({ accountId: account, skipCache: true }).catch(() => null);
      if (state) queryClient.setQueryData(accountStateKeys.state(account), state);
      invalidateAccountState(queryClient, true, true, account);
      void refreshModelAvailability(queryClient);
      await queryClient.invalidateQueries({ queryKey: qk.project.summary(projectId) });
      // The onboarding chat hands its job to the first message, and is over.
      const chatJob = signupChatKickoff(projectId, tKickoff);
      useSignupChatStore.getState().stop();
      successToast(t('startedTitle'), chatJob ? undefined : { description: t('startedDescription') });
      if (!firstVisit) {
        setScreen(null);
        if (projectId !== route) router.replace(uiRoutes().project(encodeURIComponent(projectId)));
        else stripParam(SIGNUP_TRIAL_PARAM);
        return;
      }
      // The workspace's first visit starts the onboarding (KRTX-5732): the
      // first chat opens with the kickoff queued, and its composer sends it
      // once a model can run it (`'when-ready'`; with no model it waits under
      // the Connect rows). The first chat's address carries no trial marker,
      // so the marker goes too, and this screen with it: lifted any earlier,
      // the usual home shows until the first chat's address is in. On the
      // workspace already open that address needs no page load.
      useFirstChatStore.getState().start(projectId);
      const firstChat = firstChatHref(projectId);
      if (projectId === route) {
        const { pathname, origin } = window.location;
        window.history.replaceState(null, '', pathname + new URL(firstChat, origin).search);
      } else router.replace(firstChat);
      useComposerPrefillStore.getState().setPrefill(projectId, chatJob?.text ?? tFirstChat('kickoff'), {
        submit: 'when-ready',
        files: chatJob?.files,
      });
    },
    [queryClient, router, t, tFirstChat, tKickoff],
  );

  const finishCanceled = useCallback(
    async (account: string) => {
      const workspace = (await listWorkspaces().catch(() => [])).find((row) => row.account_id === account);
      if (!workspace) {
        setScreen('offer');
        return;
      }
      await queryClient.invalidateQueries({ queryKey: qk.project.summary(workspace.project_id) });
      if (workspace.project_id !== routeId) router.replace(uiRoutes().project(encodeURIComponent(workspace.project_id)));
      else stripParam(SIGNUP_TRIAL_CANCELED_PARAM);
      if (!workspace.metadata?.onboarding_completed_at) {
        infoToast(t('canceledTitle'), { description: t('canceledDescription') });
        return;
      }
      infoToast(t('canceledTitle'), {
        description: t('canceledDescription'),
        duration: Infinity,
        actions: [{ label: t('startAction'), onClick: () => void openSignupTrialCheckout(workspace.project_id, account) }],
      });
    },
    [queryClient, routeId, router, t],
  );

  const resume = useCallback(
    async (account: string, route: string, step: number) => {
      setScreen('resuming');
      if (step) track('trial_reminder_clicked', { step, account_id: account }, { beforeNavigation: true });
      if (await openSignupTrialCheckout(route, account)) return;
      setScreen(null);
      stripParam(SIGNUP_TRIAL_RESUME_PARAM);
      stripParam(TRIAL_REMINDER_PARAM);
    },
    [],
  );

  useEffect(() => {
    // The marker went: the next one is a new visit, also for the same account (a trial link after a left Checkout).
    if (!accountId) handled.current = null;
    if (!routeId || !accountId || handled.current === accountId) return;
    handled.current = accountId;
    if (!started && !canceled) {
      void resume(accountId, routeId, reminderStep).catch(() => setScreen('offer'));
      return;
    }
    if (started) {
      fireConfetti();
      void finishStarted(accountId, routeId).catch(() => setScreen('failed'));
      return;
    }
    void finishCanceled(accountId).catch(() => setScreen('offer'));
  }, [accountId, canceled, finishCanceled, finishStarted, reminderStep, resume, routeId, started]);

  if (!screen || !accountId || !routeId) return null;

  if (screen === 'heard_from') return <HeardFromQuestion onDone={() => heardFromDone.current()} />;

  const retry = () => void finishStarted(accountId, routeId).catch(() => setScreen('failed'));
  const startTrial = () => {
    setStarting(true);
    void openSignupTrialCheckout(routeId, accountId)
      .then((opened) => {
        if (!opened) errorToast(t('offerFailed'));
      })
      .catch(() => errorToast(t('offerFailed')))
      .finally(() => setStarting(false));
  };

  const copy = {
    setting_up: { title: t('setupTitle'), description: t('setupDescription') },
    pending: { title: t('pendingTitle'), description: t('pendingDescription') },
    failed: { title: t('setupFailedTitle'), description: t('setupFailedDescription') },
    offer: { title: t('canceledTitle'), description: t('canceledDescription') },
    resuming: { title: t('resumingTitle'), description: t('resumingDescription') },
  }[screen];

  return (
    <div
      className="bg-background fixed inset-0 z-50 flex items-center justify-center p-6"
      data-slot="signup-trial-return"
      data-screen={screen}
      role={screen === 'failed' ? 'alert' : 'status'}
      aria-live="polite"
    >
      <div className="flex max-w-sm flex-col items-center gap-4 text-center">
        <KortixLogo size={28} variant="icon" className="text-foreground" aria-hidden="true" />
        <div className="space-y-1">
          <h1 className="text-foreground text-base font-medium">{copy.title}</h1>
          <p className="text-muted-foreground text-sm">{copy.description}</p>
        </div>
        {screen === 'setting_up' || screen === 'resuming' ? <Loading className="size-4" /> : null}
        {screen === 'pending' || screen === 'failed' ? (
          <Button type="button" onClick={retry}>
            {t('retryAction')}
          </Button>
        ) : null}
        {screen === 'offer' ? (
          <div className="flex flex-col items-center gap-1">
            <Button type="button" onClick={startTrial} disabled={starting} aria-busy={starting || undefined}>
              {starting ? <Loading className="size-3.5" /> : null}
              {t('startAction')}
            </Button>
            {/* The card is required: the way out is to leave, not a workspace without it. */}
            <Button
              type="button"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => void signOut()}
            >
              {tCommon('text48f0d3d397d4')}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
