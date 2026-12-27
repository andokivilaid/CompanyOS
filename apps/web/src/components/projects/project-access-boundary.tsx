'use client';

import { ShieldWarningIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useLocale, useTranslations } from '@/i18n/use-translations';
import Link from 'next/link';
import { useParams, useSearchParams } from 'next/navigation';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';

import { Button } from '@kortix/ui/button';
import Loading from '@kortix/ui/loading';
import { Textarea } from '@kortix/ui/textarea';
import { AuthFrame } from '@kortix/ui/internal/auth/auth-card-shell';
import { ProjectPendingScreen } from '@/components/projects/project-pending-screen';
import { DetailPanel, DetailRow } from '@kortix/ui/internal/auth/auth-consent';
import { ErrorStrip, Rise, StepHeader } from '@kortix/ui/internal/auth/auth-primitives';
import { useAuth } from '@/features/providers/auth-provider';
import { useAdminRole } from '@kortix/ui/internal/hooks/admin/use-admin-role';
import { useSignedOutRedirect } from '@/lib/auth/use-signed-out-redirect';
import { PROJECT_LANDING_PATH } from '@kortix/ui/internal/lib/onboarding/landing-destination';
import { forgetLastProjectId } from '@kortix/ui/internal/lib/onboarding/last-project-cookie';
import { useAppHome } from '@kortix/ui/internal/lib/onboarding/use-app-home';
import { focusWithoutScroll } from '@kortix/ui/internal/lib/utils/focus-without-scroll';
import type { RequestWorkspaceAccessResult, WorkspaceState } from '@kortix/sdk';
import { formatWorkspaceDate } from '@kortix/ui/workspace/project-selector/project-selector-model';
import { errorStatus, prefetchSessionOpen, prefetchWorkspaceShell, useAdminImpersonate, useRestoreWorkspace, useWorkspaceAccess, type WorkspaceAccess } from '@kortix/sdk/react';
import { prefetchSessionRouteReads } from '@kortix/ui/session/status/session-route-prefetch';
import { useHomeTypingBuffer } from '@/components/projects/use-home-typing-buffer';
import {
  SIGNUP_TRIAL_CANCELED_PARAM,
  SIGNUP_TRIAL_PARAM,
  SIGNUP_TRIAL_RESUME_PARAM,
  workspaceSeedPending,
} from '@/features/billing/signup-trial';

/** Matches the server's own ceiling (apps/api projects access-requests route). */
const MESSAGE_MAX_LENGTH = 2_000;

// ─── State machine (pure — see project-access-boundary.test.ts) ───────────────

/**
 * Every screen this boundary can show. Each state owns exactly one heading,
 * which is what stops the three-headings-for-one-form problem.
 */
export type AccessGateState = 'request' | 'sent' | 'alreadyRequested' | 'notFound' | 'unavailable';

/** The two states where the user has asked and is waiting on a human. */
export type WaitingGateState = Extract<AccessGateState, 'sent' | 'alreadyRequested'>;

/**
 * Translation keys under `hardcodedUi.projectAccessBoundary`. The copy lives in
 * translations/*.json; keeping the keys here lets the test resolve them against
 * en.json and assert the real English reads correctly.
 *
 * There is no eyebrow/kicker: the auth dialect this screen belongs to is a
 * mark, a heading and a description, and nothing else.
 */
export interface AccessGateCopyKeys {
  heading: string;
  body: string;
}

const GATE_COPY_KEYS: Record<AccessGateState, AccessGateCopyKeys> = {
  request: { heading: 'privateHeading', body: 'privateBody' },
  sent: { heading: 'waitingHeading', body: 'sentBody' },
  alreadyRequested: { heading: 'waitingHeading', body: 'alreadyBody' },
  notFound: { heading: 'notFoundHeading', body: 'notFoundBody' },
  unavailable: { heading: 'errorHeading', body: 'errorBody' },
};

export function gateCopyKeys(state: AccessGateState): AccessGateCopyKeys {
  return GATE_COPY_KEYS[state];
}

export { errorStatus, workspaceAccessQueryOptions as projectGateQuery } from '@kortix/sdk/react';

/**
 * Maps a failed `getProject` to the screen it should show. 403 is the only
 * status that leads to the request form — every other failure is terminal, so
 * an unknown status must never render a form whose request cannot succeed.
 */
export function gateStateForError(error: unknown): AccessGateState {
  const status = errorStatus(error);
  if (status === 403) return 'request';
  if (status === 404) return 'notFound';
  return 'unavailable';
}

/**
 * Maps `requestProjectAccess`'s three-way result to the next screen.
 * `already_has_access` returns null: the caller re-fetches instead, because the
 * project is readable now and the right screen is the project itself.
 */
export function gateStateForRequestResult(status: RequestWorkspaceAccessResult['status']): WaitingGateState | null {
  switch (status) {
    case 'created':
      return 'sent';
    case 'pending':
      return 'alreadyRequested';
    case 'already_has_access':
      return null;
  }
}

/** True while the screen should keep polling for an approval. */
export function shouldPollForApproval(state: AccessGateState): boolean {
  return state === 'sent' || state === 'alreadyRequested';
}

/**
 * The three 403 faces. Only these know who the caller is and that the project
 * exists, so only these show the account/project facts, the approval note, and
 * the platform-admin escape hatch.
 */
export function isForbiddenState(state: AccessGateState): boolean {
  return state === 'request' || shouldPollForApproval(state);
}

/** What the primary button on a given screen does. */
export type GateAction = 'request' | 'recheck' | 'retry' | 'leave';

/**
 * `notFound` is the odd one out: it is terminal, so its primary action is the
 * way out rather than a retry. Offering "Try again" on a deleted project just
 * re-runs a request that can only 404 again.
 */
export function gateAction(state: AccessGateState): GateAction {
  switch (state) {
    case 'request':
      return 'request';
    case 'sent':
    case 'alreadyRequested':
      return 'recheck';
    case 'unavailable':
      return 'retry';
    case 'notFound':
      return 'leave';
  }
}

/**
 * Where a failing project's escape links may point (JAY-729).
 *
 * `appHome` comes from the last-project cookie — which usually names EXACTLY
 * the project this gate is refusing, because the shell records a project the
 * moment its detail loads. "Back to projects" then navigated the user straight
 * back into the screen they were escaping. When the remembered home IS the
 * failing project, the escape is the landing door, which resolves a project
 * the user can actually open (or renders its own inline empty state).
 */
export function gateEscapePath(appHome: string, projectId: string): string {
  return appHome === `/workspaces/${projectId}` ? PROJECT_LANDING_PATH : appHome;
}

/**
 * Decides which screen wins when the user has a request in flight AND the
 * project fetch is failing.
 *
 * A sent request has to survive a *transient* failure — an expired JWT, a 500,
 * a tunnel drop — or an unattended waiting screen silently turns back into a
 * blank request form for a request that was already sent. It must NOT survive a
 * *terminal* one: if the project is deleted while the user waits, telling them
 * to keep waiting means polling forever against something that no longer
 * exists.
 */
export function resolveGateState(
  waiting: WaitingGateState | null,
  errorState: AccessGateState | null,
): AccessGateState {
  if (errorState === 'notFound') return 'notFound';
  return waiting ?? errorState ?? 'unavailable';
}

/**
 * Back from the signup trial's Checkout (KRTX-5522), the workspace may still
 * be provisioning (404 before its row, `workspaceSeedPending` before its
 * manifest) or not stamped onboarded yet: the Checkout opened before it was
 * ready. Each holds the pending frame, so the person sees neither "not found",
 * a workspace with no config, nor the setup wizard, until
 * `SignupTrialReturnWatcher` settles the workspace and refetches this read,
 * or drops the URL marker.
 */
export function signupTrialSettling(input: {
  trialReturn: boolean;
  errorState: AccessGateState | null;
  /** The workspace's metadata; null while there is no readable workspace. */
  metadata: Record<string, unknown> | null;
}): boolean {
  if (!input.trialReturn) return false;
  if (input.errorState === 'notFound') return true;
  return input.metadata !== null && (workspaceSeedPending(input.metadata) || !input.metadata.onboarding_completed_at);
}

/** What the boundary renders: the pending frame, the project, a deleting workspace, or a gate screen. */
export type BoundaryView = 'pending' | 'project' | 'deleting' | 'gate';

/**
 * Unresolved auth outranks everything, a cached project included: no result
 * is an access decision until identity cleanup and token publication finish.
 *
 * After that the project stays up for as long as the query holds its data. A
 * failed REFETCH keeps that data (TanStack v5 sets `status: 'error'` and leaves
 * `data`), so a transient 500, timeout or tunnel drop used to replace a working
 * shell with the error screen. Only a terminal verdict takes it away: 403 (the
 * request-access form) or 404 (not found).
 */
export function resolveBoundaryView(input: {
  authReady: boolean;
  isPending: boolean;
  hasData: boolean;
  workspaceState?: WorkspaceState;
  errorState: AccessGateState | null;
}): BoundaryView {
  if (!input.authReady || input.isPending) return 'pending';
  if (input.hasData && input.errorState !== 'request' && input.errorState !== 'notFound') {
    // K2: a deleted workspace stays readable to its owners until it is erased
    // (`state: 'deleting'`). It opens nothing; the owner restores it or leaves.
    if (input.workspaceState === 'deleting') return 'deleting';
    return 'project';
  }
  return 'gate';
}

/** The `[sessionId]` route segment, when the current route has one. */
export function routeSessionIdFromParams(params: Record<string, unknown> | null | undefined): string | null {
  const value = params?.sessionId;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

// ─── Boundary ────────────────────────────────────────────────────────────────

interface ProjectAccessBoundaryProps {
  projectId: string;
  children: ReactNode;
}

/** Isolated sibling so `useHomeTypingBuffer`'s `usePathname()` does not re-render `ProjectAccessBoundary` or the shell on every route change. */
function HomeTypingBufferHost({ userId }: { userId: string | null }) {
  useHomeTypingBuffer(userId);
  return null;
}

/** Isolated sibling so `useParams()` does not re-render `ProjectAccessForUser` or the shell on every route change. */
function SessionRoutePrefetcher({ projectId, enabled }: { projectId: string; enabled: boolean }) {
  const queryClient = useQueryClient();
  const routeSessionId = routeSessionIdFromParams(useParams());
  useEffect(() => {
    if (!enabled || !routeSessionId) return;
    void prefetchSessionOpen(queryClient, projectId, routeSessionId);
    prefetchSessionRouteReads(queryClient, projectId, routeSessionId);
  }, [enabled, projectId, routeSessionId, queryClient]);
  return null;
}

/** Mounted once a workspace could still be settling from signup trial checkout, and kept until it unmounts; a workspace onboarded before it opened never reads `useSearchParams()`. */
function SignupTrialSettleGate({
  errorState,
  metadata,
  children,
}: {
  errorState: AccessGateState | null;
  metadata: Record<string, unknown> | null;
  children: ReactNode;
}) {
  const searchParams = useSearchParams();
  const settling = signupTrialSettling({
    trialReturn: Boolean(
      searchParams?.has(SIGNUP_TRIAL_PARAM) ||
        searchParams?.has(SIGNUP_TRIAL_CANCELED_PARAM) ||
        searchParams?.has(SIGNUP_TRIAL_RESUME_PARAM),
    ),
    errorState,
    metadata,
  });
  if (settling) return <ProjectPendingScreen />;
  return <>{children}</>;
}

export function ProjectAccessBoundary(props: ProjectAccessBoundaryProps) {
  const { user } = useAuth();
  useSignedOutRedirect();
  return (
    <>
      {/* Sibling above the keyed child, so the buffer survives the remount when the user
          id resolves: keys typed before the home composer exists land in it. */}
      <HomeTypingBufferHost userId={user?.id ?? null} />
      <ProjectAccessForUser key={`${props.projectId}:${user?.id ?? 'pending'}`} {...props} />
    </>
  );
}

function ProjectAccessForUser({ projectId, children }: ProjectAccessBoundaryProps) {
  const { user, isLoading: isAuthLoading } = useAuth();
  const authReady = !isAuthLoading && !!user?.id;
  const access = useWorkspaceAccess(projectId, { authReady });
  const { query } = access;

  // Do not speculate on inaccessible projects: a deleted URL must settle
  // from the access check alone, without a burst of shell/session 404s.
  const queryClient = useQueryClient();
  const prefetchReady = authReady && query.isSuccess && query.isFetchedAfterMount;

  useEffect(() => {
    if (!prefetchReady || !projectId) return;
    prefetchWorkspaceShell(queryClient, projectId);
  }, [prefetchReady, projectId, queryClient]);

  const errorState = query.isError ? gateStateForError(query.error) : null;
  const state = resolveGateState(access.waiting ? gateStateForRequestResult(access.waiting) : null, errorState);

  const metadata = query.data?.metadata ?? null;
  const mayNeedTrialSettle =
    errorState === 'notFound' ||
    (metadata !== null && (workspaceSeedPending(metadata) || !metadata.onboarding_completed_at));
  // Once mounted, the gate stays: dropping it when the setup is stamped would
  // remount the workspace under it and lose the setup's exit to its first
  // chat (the kickoff prompt ProjectHome holds in state, KRTX-5809).
  const [trialSettleGate, setTrialSettleGate] = useState(mayNeedTrialSettle);
  if (mayNeedTrialSettle && !trialSettleGate) setTrialSettleGate(true);

  const forbidden = errorState === 'request';
  // The two TERMINAL unrenderable verdicts. `unavailable` is deliberately not
  // here: a transient 500/tunnel drop must not forget a project that will read
  // fine on the next attempt.
  const unrenderable = forbidden || errorState === 'notFound';

  // Stop this screen from becoming the user's permanent landing page. If the
  // remembered project is one they cannot read — access denied, or DELETED —
  // every `/` hit, every sign-in, and the settings exit would redirect straight
  // back here (JAY-729's softlock). The shell's self-heal does not fire for
  // the 403 case: a private project is a legitimate 403 surface, not a failed
  // fetch. Forget it and let the landing door resolve a project they can open.
  useEffect(() => {
    if (!unrenderable) return;
    forgetLastProjectId(user?.id, projectId);
  }, [unrenderable, projectId, user?.id]);

  // The full-page frame every "opening a project" surface shares — the Kortix
  // mark, nothing else. This is what a hard refresh of `/workspaces/<id>` or of
  // a session route shows for the length of one session check plus one
  // getProject, so it is the most-seen loading surface in the product.
  //
  // It used to be `AuthPendingScreen footer={false}` — the auth sub-flows'
  // quiet spinner with its legal line switched off. Two things were wrong with
  // it: a bare spinner on an empty field is the least branded frame we ship,
  // and `footer={false}` existed only to stop Terms/Privacy flashing for the
  // length of one fetch on the way into a shell that has no footer. Neither
  // problem exists once the frame is the mark. `AuthPendingScreen` still owns
  // the consent flows, and the gate screens below still use `AuthFrame`.
  //
  // A disabled query is pending, not loading. Wait for identity cleanup and
  // token publication before interpreting any result as an access decision.
  const view = resolveBoundaryView({
    authReady,
    // A project this device kept renders at once while the mount refetch
    // revalidates it (spec 34, instant loads). A 404 or 403 from that refetch
    // still replaces it with the gate.
    isPending: query.isPending,
    hasData: query.data !== undefined,
    workspaceState: query.data?.state,
    errorState,
  });
  if (view === 'pending') return <ProjectPendingScreen />;

  const rendered =
    view === 'deleting' ? (
      <DeletingWorkspaceScreen
        projectId={projectId}
        name={query.data?.name ?? ''}
        deletionScheduledFor={query.data?.deletion_scheduled_for ?? null}
      />
    ) : view === 'project' ? (
      <>
        <SessionRoutePrefetcher projectId={projectId} enabled={prefetchReady} />
        {children}
      </>
    ) : (
      <AccessGateScreen
        projectId={projectId}
        state={state}
        access={access}
      />
    );

  if (trialSettleGate) {
    return (
      <SignupTrialSettleGate errorState={errorState} metadata={metadata}>
        {rendered}
      </SignupTrialSettleGate>
    );
  }

  return rendered;
}

// ─── Deleting ────────────────────────────────────────────────────────────────

/**
 * An owner opened a workspace inside its restore window (design.md K2).
 * Restore (`POST /v1/workspaces/:id/restore`) brings it back for every member;
 * the escape goes to the next workspace. The remembered landing target is
 * forgotten, so `/` does not land here again.
 */
function DeletingWorkspaceScreen({
  projectId,
  name,
  deletionScheduledFor,
}: {
  projectId: string;
  name: string;
  deletionScheduledFor: string | null;
}) {
  const t = useTranslations('workspaces.deleting');
  const locale = useLocale();
  const { user } = useAuth();
  const escapeHome = gateEscapePath(useAppHome(), projectId);
  useEffect(() => {
    forgetLastProjectId(user?.id, projectId);
  }, [user?.id, projectId]);
  const restore = useRestoreWorkspace(projectId);
  const date = formatWorkspaceDate(deletionScheduledFor, locale);
  return (
    <AuthFrame art={false}>
      <Rise key="h-deleting">
        <StepHeader title={t('title', { name })} description={t('body', { date })} />
      </Rise>
      <Rise key="b-deleting" delay={0.06}>
        <div className="outline-none">
          {restore.isError ? <ErrorStrip message={(restore.error as Error)?.message || t('restoreFailed')} /> : null}
          <Button
            type="button"
            size="lg"
            className="mt-5 w-full gap-1.5"
            onClick={() => restore.mutate()}
            disabled={restore.isPending}
          >
            {restore.isPending ? <Loading className="size-4 shrink-0" /> : null}
            {t('restore')}
          </Button>
          <Button asChild variant="ghost" size="lg" className="mt-2 w-full">
            <Link href={escapeHome} prefetch>
              {t('back')}
            </Link>
          </Button>
        </div>
      </Rise>
    </AuthFrame>
  );
}

// ─── Screen ──────────────────────────────────────────────────────────────────

/**
 * Composed from the auth consent vocabulary (AuthFrame / Rise / StepHeader /
 * DetailPanel / ErrorStrip) so this reads as the same product as the CLI and
 * OAuth consent screens. Flat on the background, left-aligned, 380px — no card,
 * no wallpaper.
 */
function AccessGateScreen({
  projectId,
  state,
  access: { rechecking, recheckNow, request: requestMutation },
}: {
  projectId: string;
  state: AccessGateState;
  access: WorkspaceAccess;
}) {
  const t = useTranslations('hardcodedUi');
  const { user } = useAuth();
  // Where both "Back to projects" controls below point. Leaving THIS project
  // (access denied, or the user just left it) is not a browse-the-list escape,
  // so it goes to the latest project this user has open, never the removed
  // `/workspaces` list.
  //
  // `useAppHome` reads a cookie, so it is browser-only. This screen never
  // reaches the server render — the boundary above returns the pending frame
  // while its getProject query is loading, which is its state on the server —
  // so the value can go straight into an href without desyncing hydration.
  const appHome = useAppHome();
  // Never link the escape back into the project that is failing — the cookie
  // behind `useAppHome` usually names exactly this project. See gateEscapePath.
  const escapeHome = gateEscapePath(appHome, projectId);
  const { data: adminRole } = useAdminRole();
  const noteId = useId();
  const [message, setMessage] = useState('');
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [bypassError, setBypassError] = useState<string | null>(null);

  const bodyRef = useRef<HTMLDivElement>(null);
  const shownState = useRef(state);

  // Submitting replaces the form, which would otherwise strand keyboard focus
  // on <body> with nothing announced. Focusing the body block reads the new
  // step aloud. preventScroll is mandatory — a bare focus() into this animated
  // layer scrolls the overflow ancestor. Guarded so it never fires on mount.
  useEffect(() => {
    if (shownState.current === state) return;
    shownState.current = state;
    focusWithoutScroll(bodyRef.current);
  }, [state]);

  // Platform-admin escape hatch: act as the project's account (the same grant
  // as Admin → Accounts → Open as account: one hour, a banner, audited on the
  // customer's account), then reload so every read runs inside the grant. A
  // reload, not a refetch: the shell's cached reads ran as the operator.
  const bypassMutation = useAdminImpersonate();
  const openAsAdmin = () => {
    setBypassError(null);
    bypassMutation.mutate(
      { projectId, reason: `Open as admin: project ${projectId}` },
      {
        onSuccess: () => window.location.reload(),
        onError: (error: Error) =>
          setBypassError(error.message || t.raw('projectAccessBoundary.bypassFailed')),
      },
    );
  };

  const copy = gateCopyKeys(state);
  const forbidden = isForbiddenState(state);
  const action = gateAction(state);
  const showAdminBypass = forbidden && !!adminRole?.isAdmin;

  return (
    <AuthFrame art={false}>
      {/*
        Keyed on `state` so a step change replays the same two-part rise the
        auth flow uses everywhere else: header first, body 60ms behind.
      */}
      <Rise key={`h-${state}`}>
        <StepHeader
          title={t.raw(`projectAccessBoundary.${copy.heading}`)}
          description={t.raw(`projectAccessBoundary.${copy.body}`)}
        />
      </Rise>

      <Rise key={`b-${state}`} delay={0.06}>
        <div ref={bodyRef} tabIndex={-1} className="outline-none">
          {inlineError ? <ErrorStrip message={inlineError} /> : null}
          {bypassError ? <ErrorStrip message={bypassError} /> : null}

          {forbidden ? (
            <DetailPanel>
              <DetailRow
                label={t.raw('projectAccessBoundary.accountLabel')}
                value={user?.email ?? t.raw('projectAccessBoundary.thisAccount')}
              />
              <DetailRow
                label={t.raw('projectAccessBoundary.projectLabel')}
                value={projectId}
                mono
              />
            </DetailPanel>
          ) : null}

          {action === 'request' ? (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                // The button is aria-disabled rather than disabled so it keeps
                // focus in flight, which means it stays clickable and the guard
                // has to live here.
                if (requestMutation.isPending) return;
                setInlineError(null);
                requestMutation.mutate(message, {
                  onError: (error: Error) =>
                    setInlineError(error.message || t.raw('projectAccessBoundary.requestFailed')),
                });
              }}
            >
              <label
                htmlFor={noteId}
                className="text-muted-foreground mt-5 mb-2 block text-sm font-medium"
              >
                {t.raw('projectAccessBoundary.noteLabel')}
              </label>
              <Textarea
                id={noteId}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                maxLength={MESSAGE_MAX_LENGTH}
                minHeight={76}
                maxHeight={140}
                placeholder={t.raw('projectAccessBoundary.notePlaceholder')}
                // Deliberately NOT disabled while pending: disabling a focused
                // element drops keyboard focus to <body>. read-only:opacity-60
                // supplies the state the `disabled:` styles would have.
                readOnly={requestMutation.isPending}
                className="read-only:cursor-default read-only:opacity-60"
              />
              <Button
                type="submit"
                size="lg"
                className="mt-5 w-full aria-disabled:pointer-events-none aria-disabled:opacity-50"
                aria-disabled={requestMutation.isPending}
              >
                {requestMutation.isPending ? <Loading className="size-4 shrink-0" /> : null}
                {t.raw('projectAccessBoundary.requestAction')}
              </Button>
            </form>
          ) : action === 'leave' ? (
            // Terminal. The way out IS the primary action, so it carries the
            // button's own styling rather than the quiet link the other screens
            // show underneath — an anchor, so the payload is already cached.
            <Button asChild size="lg" className="mt-5 w-full">
              <Link href={escapeHome} prefetch>
                {t.raw('projectAccessBoundary.projectsAction')}
              </Link>
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              variant={action === 'recheck' ? 'secondary' : 'default'}
              className="mt-5 w-full"
              onClick={recheckNow}
              disabled={rechecking}
            >
              {rechecking ? <Loading className="size-4 shrink-0" /> : null}
              {action === 'recheck'
                ? t.raw('projectAccessBoundary.checkNowAction')
                : t.raw('projectAccessBoundary.tryAgainAction')}
            </Button>
          )}

          {action !== 'leave' || showAdminBypass ? (
            <div className="text-muted-foreground mt-8 space-y-2 text-sm">
              {forbidden ? <p>{t.raw('projectAccessBoundary.approvalNote')}</p> : null}
              <div className="flex items-center justify-between gap-3">
                {action === 'leave' ? (
                  <span />
                ) : (
                  <Link
                    href={escapeHome}
                    prefetch
                    className="hover:text-foreground -my-2 inline-block cursor-pointer py-2 underline-offset-4 transition-colors hover:underline"
                  >
                    {t.raw('projectAccessBoundary.projectsAction')}
                  </Link>
                )}
                {/*
                  403 only: the API answers a live workspace the caller cannot
                  read with 403 workspace_access_denied, and a 404 means the
                  workspace is gone. Acting as the account cannot resurrect a
                  deleted workspace or clear a 500.
                */}
                {showAdminBypass ? (
                  <Button
                    type="button"
                    variant="ghost"
                    className="text-kortix-orange hover:text-kortix-orange hover:bg-kortix-orange/10 -mr-2 h-7 shrink-0 px-2 text-xs"
                    onClick={openAsAdmin}
                    disabled={bypassMutation.isPending}
                  >
                    {bypassMutation.isPending ? (
                      <Loading className="size-3.5 shrink-0" />
                    ) : (
                      <ShieldWarningIcon className="size-3.5 shrink-0" />
                    )}
                    {t.raw('projectAccessBoundary.openAsAdmin')}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      </Rise>
    </AuthFrame>
  );
}
