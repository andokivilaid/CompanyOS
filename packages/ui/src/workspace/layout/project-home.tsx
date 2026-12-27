'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { SplitNoticeBanner } from '../settings/split-notice-banner';
import { SetupBanner } from '../setup/setup-banner';
import { useTranslations } from '../../i18n';
import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from 'react';

import {
  ComposerChatInput,
  type ComposerChatCall,
  type ComposerOptions,
} from '../../session/composer/composer-chat-input';
import { COMPOSER_RAISED_CARD_CLASS } from '../../session/composer/composer';
import { ComposerDropZone } from '../../session/composer/composer-drop-zone';
import type { DraftScope } from '../../session/composer/draft/composer-draft';
import type { AttachedFile } from '../../session/composer/session-chat-input';
import { SidebarToggle } from '../../internal/layout/sidebar-toggle';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useIsMobile } from '../../internal/hooks';
import { useProjectCan, useProjectCans } from '../../internal/lib/use-project-can';
import { useComposerPrefillStore } from '../../internal/stores/composer-prefill-store';
import {
  firstChatHref,
  isFirstChatRequested,
  useFirstChatPending,
  useFirstChatStore,
} from '../../internal/stores/first-chat-store';
import { ProjectScope } from '../../internal/project-scope';
import { useUiComponents, useUiRouter, useUiSearchParams } from '../../providers/ui-provider';
import {
  getProject,
  listProjectAccessRequests,
  listProjectSandboxes,
  type SandboxTemplate,
  type SessionPromptOverrides,
} from '@kortix/sdk';
import type { AttachmentSubmission } from '../../session/composer/attachment-submission';
import { contract, qk, useAgentFileScope, useProjectConfig, useRuntimeAgents, type Command } from '@kortix/sdk/react';
import { MY_KORTIX_SANDBOX_SLUG, isMyKortixAgentName } from '@kortix/shared';
import { reviewHref } from '../../internal/lib/capability-tab-routes';
import { AccessRequestsBell } from '../home/access-requests-bell';
import { NoAgentHome, type NoAgentReason } from '../home/no-agent-home';
import { composerSelectableAgents } from '../../session/composer/composer-agent-access';
import { readOnboardingProfile } from '../home/workspace-onboarding-steps';
import { SandboxPicker } from '../home/sandbox-picker';

const FirstChat = lazy(() => import('../home/first-chat').then((m) => ({ default: m.FirstChat })));
import type { OnboardingCheckout } from '../home/workspace-onboarding-wizard';

const WorkspaceOnboardingWizard = lazy(() =>
  import('../home/workspace-onboarding-wizard').then((m) => ({
    default: m.WorkspaceOnboardingWizard,
  })),
);
import { ProjectHomeWallpaper, ProjectHomeWelcomeBody } from '../home/welcome-body';
import { useProjectHomeCall } from './use-project-home-call';
import { useProjectHomeSend } from './use-project-home-send';
import { SpacePicker } from '../session-spaces/space-picker';
import type { FileScope } from '../../files/drives/own-file-scope';
import { FileScopeChoices, useFileScopeAvailable, useFileScopeText } from '../../files/drives/file-scope-menu';

// This path is this view's public surface — the instant session shell and the
// IAM tests already import from here, so the moved pieces keep their address.
export { ProjectHomeWelcomeBody } from '../home/welcome-body';

/** What finishing the onboarding takes. Module-level: the batch key needs a stable list. */
const ONBOARDING_ACTIONS = [
  PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE,
  PROJECT_ACTIONS.PROJECT_SESSION_START,
] as const;

/** How often a home with no runnable agent re-reads the project, waiting for one. */
const NO_AGENT_POLL_MS = 15_000;
const EMPTY_SANDBOX_ITEMS: SandboxTemplate[] = [];

export interface ProjectHomeSendOptions extends ComposerOptions {
  sandbox_slug?: string;
  /** The Your files choice (flag `path_access`); absent: the person's saved default applies. */
  file_scope?: FileScope;
}

/**
 * The project's home screen: the wallpaper, the floating sidebar opener, the
 * access-requests bell, and the centred column holding the composer and the
 * setup checklist.
 *
 * Until a new project's first message is sent, the column is the first chat
 * instead (`home/first-chat.tsx`): the same composer, docked at the bottom
 * under a welcome from Kortix.
 *
 * With `onboarding`, a project that is not onboarded yet shows the setup
 * wizard instead (`home/workspace-onboarding-wizard.tsx`): profile, model,
 * apps. Nothing starts a session while it is open. Finishing stamps the
 * project onboarded and opens the first chat, which sends "Onboard me" by
 * itself once a model can run it (the `kortix-onboarding` skill runs from
 * there). With no model yet, the kickoff waits in the composer under the
 * Connect rows.
 *
 * This component owns the composer's WIRING — which sandbox, which agent, what
 * a send carries, what a prefill does. Everything it renders is a component of
 * its own under `../home/`, and the column's layout lives in
 * `ProjectHomeWelcomeBody` because the instant session shell renders that same
 * column with none of this wiring.
 */
export type ProjectHomeProps = {
  projectId: string;
  /**
   * Replaces the send. Default: `useProjectHomeSend` creates the session with
   * the prompt and opens it.
   */
  onSend?: (
    text: string,
    files: AttachedFile[] | undefined,
    options?: ProjectHomeSendOptions,
    attachments?: AttachmentSubmission,
  ) => void | Promise<void>;
  /** With `onSend`: a create is in flight. */
  busy?: boolean;
  /** With the default send: runs first; throw to refuse the send (the draft stays). */
  beforeSend?: () => Promise<void>;
  /**
   * A project that is not onboarded yet opens on the setup wizard, then the
   * first chat. Off by default: a white-label or SDK host decides its own
   * first run. Kortix web turns it on.
   */
  onboarding?: boolean;
  /**
   * With `onboarding`: the setup ends on the host's checkout instead of opening
   * the workspace (Kortix web's signup trial).
   */
  onboardingCheckout?: OnboardingCheckout;
};

/**
 * Self-contained: the composer and its pickers read the project from
 * `SessionIdsProvider`, so the home provides it for its own subtree.
 */
export function ProjectHome(props: ProjectHomeProps) {
  return (
    <ProjectScope projectId={props.projectId}>
      <ProjectHomeView {...props} />
    </ProjectScope>
  );
}

function ProjectHomeView({
  projectId,
  onSend,
  busy,
  beforeSend,
  onboarding: onboardingEnabled = false,
  onboardingCheckout,
}: ProjectHomeProps) {
  const searchParams = useUiSearchParams();
  // The space a new session is filed in (flag `session_groups`). A space's
  // page links here with `?space=<group_id>` to start with it picked.
  const [selectedSpace, setSelectedSpace] = useState<string | null>(() => searchParams?.get('space') || null);
  const defaultSend = useProjectHomeSend(projectId, { beforeSend, groupId: selectedSpace });
  const { HomeAnnouncement } = useUiComponents();
  const send = onSend ?? defaultSend.send;
  const creating = onSend ? !!busy : defaultSend.sending;
  const tI18nHardcoded = useTranslations('hardcodedUi');
  const tFirstChat = useTranslations('firstChat');
  // The first chat never ends, but it opens only when asked for
  // (`firstChatHref`: the sidebar row or the onboarding exit). Plain project
  // home, which "New session" opens, stays the normal home.
  const firstChatPending = useFirstChatPending(projectId);
  const firstChatRequested = isFirstChatRequested(searchParams);
  const router = useUiRouter();
  const queryClient = useQueryClient();

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [selectedAgent, setSelectedAgent] = useState<string | null>(null);
  // Your files (flag `path_access`, decision AD84): undefined until the person
  // chooses in the session settings menu, so the create sends no `file_scope`
  // and the API applies their saved default for the agent, else none of
  // their files.
  const [fileScope, setFileScope] = useState<FileScope | undefined>(undefined);
  const fileScopeOn = useFileScopeAvailable(projectId);
  const [prefill, setPrefill] = useState<{
    text: string;
    id: number;
    submit?: boolean | 'when-ready';
    files?: AttachedFile[];
    options?: SessionPromptOverrides;
    restoreDraft?: boolean;
  } | null>(null);

  // The sandbox TEMPLATE catalog, not live sandbox health (that is
  // `useSandboxHealth`, its own key and its own polling). Changed only by this
  // app's own mutations, which invalidate `qk.project.sandboxes` (a prefix of
  // this key) — see `FRESHNESS.sandboxes`. Same entry as the Customize prefetch
  // and the agent editor: one `GET /sandboxes` per load, not two.
  const sandboxesQuery = useQuery({
    queryKey: qk.project.sandboxTemplates(projectId),
    queryFn: () => listProjectSandboxes(projectId),
    ...contract('config'),
    refetchOnWindowFocus: false,
  });
  const sandboxItems: SandboxTemplate[] = sandboxesQuery.data?.items ?? EMPTY_SANDBOX_ITEMS;
  const defaultSlug = sandboxesQuery.data?.default_slug ?? 'default';
  const activeSlug = selectedSlug ?? defaultSlug;
  const metaSelected = isMyKortixAgentName(selectedAgent);

  useEffect(() => {
    if (metaSelected) setSelectedSlug(null);
  }, [metaSelected]);

  const showSandboxPicker = sandboxItems.length >= 1;
  // `GET /projects/:id/access-requests` asserts project.members.manage
  // (`apps/api/src/projects/routes/access-requests.ts`), so firing it for a plain member is
  // a guaranteed 403 for a bell they could never act on anyway. Probe the leaf
  // first and keep the query disabled until it says yes — `showErrors: false`
  // only silenced the toast, the request still went out and still failed.
  const canManageMembers =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_MEMBERS_MANAGE).allowed === true;
  const accessRequests = useQuery({
    queryKey: qk.project.accessRequests(projectId),
    queryFn: () => listProjectAccessRequests(projectId, { showErrors: false }),
    retry: false,
    enabled: canManageMembers,
    ...contract('inventory'),
    refetchOnWindowFocus: false,
  });

  // The bare project row (`GET /projects/:id`, one database read), the same
  // entry page.tsx and the shell read. Not the detail: it reads the
  // repository and can take seconds, and the home must not wait on it. It
  // resolves `account_id` for the access-requests bell, the onboarding stamp
  // and the notification-center flag.
  const projectRowQuery = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    enabled: !!projectId,
    ...contract('config'),
  });
  const accountId = projectRowQuery.data?.account_id;
  // The promo waits for the onboarding stamp (KRTX-2378).
  const onboarded = Boolean(
    (projectRowQuery.data?.metadata as { onboarding_completed_at?: string } | undefined)
      ?.onboarding_completed_at,
  );
  // Only someone who can finish the onboarding is sent into it: the wizard's
  // writes, `PATCH /projects/:id/onboarding`, assert project.settings.write,
  // and it ends in the first chat (project.session.start). A role missing
  // either would meet a wizard it cannot finish on every visit. `=== true`:
  // an unresolved probe never shows the wizard to someone it is not for.
  const onboardingCans = useProjectCans(projectId, ONBOARDING_ACTIONS);
  const canSetUpProject = ONBOARDING_ACTIONS.every(
    (action) => onboardingCans[action]?.allowed === true,
  );
  // No agent the viewer may run: every send would be refused ("No agents
  // available to you"), so the chat area is a blocked state instead
  // (`home/no-agent-home.tsx`). The roster is the composer's own
  // (`useRuntimeAgents`), so the two never disagree. `undefined` while it
  // loads: a pending roster blocks nothing.
  const projectConfig = useProjectConfig(projectId);
  const { data: roster } = useRuntimeAgents({ projectId });
  const writeProbe = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_WRITE);
  const canWriteProject = writeProbe.allowed;
  // Waits for the permission probe too, so an owner never sees the member
  // variant flash before the setup one.
  const noAgent =
    roster !== undefined && !writeProbe.isLoading && composerSelectableAgents(roster).length === 0;
  // A member is told `restricted`, never `missing`: only someone who can read
  // the manifest learns the repository has none, and only someone who can
  // push gets the setup prompt.
  const noAgentReason: NoAgentReason | null = !noAgent
    ? null
    : projectConfig?.manifest_health?.state === 'missing' && canWriteProject
      ? 'setup'
      : canWriteProject
        ? 'empty'
        : 'noAccess';
  // The detail key is the prefix of the roster's key, so both re-read.
  const recheckAgents = useCallback(
    () => void queryClient.invalidateQueries({ queryKey: qk.project.detail(projectId) }),
    [queryClient, projectId],
  );
  // A push on the upstream is seen within one mirror refresh (60 s): re-read
  // while blocked, and when the tab regains focus (the person comes back from
  // their editor), so the home turns into the chat by itself.
  useEffect(() => {
    if (!noAgent) return;
    const timer = setInterval(recheckAgents, NO_AGENT_POLL_MS);
    window.addEventListener('focus', recheckAgents);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', recheckAgents);
    };
  }, [noAgent, recheckAgents]);
  const onboarding =
    onboardingEnabled && projectRowQuery.isSuccess && !onboarded && canSetUpProject && !noAgent;
  // An unstamped project whose permission probe is still out may be about to
  // show the wizard: hold the column empty rather than flash the usual home.
  const onboardingResolving =
    onboardingEnabled &&
    projectRowQuery.isSuccess &&
    !onboarded &&
    ONBOARDING_ACTIONS.some((action) => onboardingCans[action]?.isLoading);
  // The wizard's exit: the project is stamped (the wizard waited for it), so
  // open the first chat, the sidebar row and the address. The kickoff sends
  // itself once a model can run it (`'when-ready'`); a prompt that arrived
  // meanwhile stays in the composer for the person to send. Drawn as the first
  // chat from this render on, before the address catches up. Not `started`:
  // another tab or member finished first and the onboarding runs there, so
  // this one stays on the plain home (the stamp ends the wizard). `skipped`:
  // the person left through "Skip setup" to chat, so the kickoff waits in the
  // composer as a suggestion and nothing sends until they press Send.
  const [wizardFinished, setWizardFinished] = useState(false);
  const finishOnboarding = useCallback((started: boolean, skipped: boolean) => {
    if (!started) return;
    useFirstChatStore.getState().start(projectId);
    setWizardFinished(true);
    // A prompt that arrived while the wizard was open (`?q=`) wins over the kickoff.
    setPrefill(
      (pending) =>
        pending ?? { text: tFirstChat('kickoff'), id: Date.now(), submit: skipped ? undefined : 'when-ready' },
    );
    router.replace(firstChatHref(projectId));
  }, [projectId, router, tFirstChat]);
  // Bridge only the router transition. Once the URL catches up, later
  // navigation back to the plain workspace must show its normal home.
  useEffect(() => {
    if (wizardFinished && firstChatRequested) setWizardFinished(false);
  }, [firstChatRequested, wizardFinished]);
  const firstChatNow = (firstChatPending && firstChatRequested) || wizardFinished;
  // Held while a create runs. The session's address replaces `?chat=first`
  // before this page leaves, and the other layout is another composer: it would
  // mount with the sent message as its draft and hand that to the new session.
  const [firstChatHeld, setFirstChatHeld] = useState(firstChatNow);
  if (!creating && firstChatHeld !== firstChatNow) setFirstChatHeld(firstChatNow);
  const firstChat = creating ? firstChatHeld : firstChatNow;
  // A choice is sent only while the Files row shows: with the flag off the
  // create is today's. My Kortix acts as its person and sees all their files
  // (AD84), so it has no row and sends no choice.
  const filesRowShown = fileScopeOn && !onSend && !firstChat && !metaSelected;
  const chosenScope = filesRowShown ? fileScope : undefined;

  const handleSend = useCallback(
    (
      text: string,
      files: AttachedFile[] | undefined,
      options: ComposerOptions,
      attachments?: AttachmentSubmission,
    ) => {
      const sent = Promise.resolve(
        send(
          text,
          files,
          {
            ...options,
            ...(metaSelected
              ? { sandbox_slug: MY_KORTIX_SANDBOX_SLUG }
              : selectedSlug
                ? { sandbox_slug: selectedSlug }
                : {}),
            ...(chosenScope !== undefined ? { file_scope: chosenScope } : {}),
          },
          attachments,
        ),
      );
      return sent;
    },
    [chosenScope, metaSelected, selectedSlug, send],
  );

  // Nothing typed: the Send button calls a new session instead (flag
  // `voice_call`, `use-project-home-call.ts`), with the sandbox chosen here as
  // a send gets it. Only with the default send: a host's own `onSend` decides
  // what a new session is, and a call would bypass it. Not in the first chat:
  // it is the onboarding, and its kickoff is a typed message.
  const homeCall = useProjectHomeCall(projectId, { beforeSend });
  const call = useMemo<ComposerChatCall | undefined>(() => {
    if (!homeCall || onSend || firstChat) return undefined;
    return {
      inCall: homeCall.inCall,
      onCall: (options) =>
        homeCall.onCall({
          ...options,
          ...(metaSelected
            ? { sandbox_slug: MY_KORTIX_SANDBOX_SLUG }
            : selectedSlug
              ? { sandbox_slug: selectedSlug }
              : {}),
          ...(chosenScope !== undefined ? { file_scope: chosenScope } : {}),
        }),
    };
  }, [homeCall, onSend, firstChat, metaSelected, selectedSlug, chosenScope]);

  const isMobile = useIsMobile();
  const pendingPrefill = useComposerPrefillStore((s) => s.prefillByProject[projectId]);
  const consumePrefill = useComposerPrefillStore((s) => s.consume);

  // Send rejects on failure so the composer keeps its attachment handles.
  // These callers have no composer draft; the session hook shows the error.
  const sendOutsideComposer = useCallback(
    (text: string, options: ComposerOptions) => {
      void Promise.resolve(handleSend(text, undefined, options)).catch(() => undefined);
    },
    [handleSend],
  );

  useEffect(() => {
    if (!pendingPrefill) return;
    // Apply what `consume` returns, never the render-time snapshot: the
    // typing buffer may have dropped the entry since this render (another
    // account signed in on the tab), and a dropped entry must not land.
    const taken = consumePrefill(projectId);
    if (!taken) return;
    setPrefill({
      text: taken.text,
      id: Date.now(),
      submit: taken.submit,
      files: taken.files,
      options: taken.options,
      restoreDraft: taken.restoreDraft,
    });
  }, [pendingPrefill, projectId, consumePrefill]);

  const handleCommand = useCallback(
    (cmd: Command, args: string | undefined, options: ComposerOptions) => {
      sendOutsideComposer(`/${cmd.name}${args ? ` ${args}` : ''}`, options);
    },
    [sendOutsideComposer],
  );

  const applySuggestion = (s: string) => {
    setPrefill({ text: s, id: Date.now() });
  };

  // The home composer has no session yet, so its unsent draft is keyed by the
  // project. Memoized because it crosses into a `React.memo`-wrapped composer.
  const draftScope = useMemo<DraftScope>(() => ({ kind: 'project', projectId }), [projectId]);

  // The template chooser is the Sandbox row of the session settings (the
  // gear, or the `chat_input` control), not on the bar — the bar keeps only
  // agent + model. Meta takes a fixed sandbox, so it gets the indicator
  // instead of a picker whose choice would be ignored.
  const resetSandbox = useCallback(() => setSelectedSlug(null), []);
  const tFileScope = useTranslations('fileScope');
  const tThreads = useTranslations('threads');
  const sandboxSlot = useMemo(
    () =>
      !metaSelected && showSandboxPicker
        ? {
            summary: selectedSlug
              ? (sandboxItems.find((t) => t.slug === selectedSlug)?.name ?? selectedSlug)
              : tThreads('chatInputAgentDefault'),
            overridden: selectedSlug !== null,
            control: (
              <SandboxPicker
                items={sandboxItems}
                activeSlug={activeSlug}
                selectedSlug={selectedSlug}
                onSelect={setSelectedSlug}
              />
            ),
            onReset: resetSandbox,
            resetLabel: tFileScope('resetDefault'),
          }
        : undefined,
    [metaSelected, showSandboxPicker, selectedSlug, sandboxItems, activeSlug, resetSandbox, tFileScope, tThreads],
  );

  // The Files row of the session settings menu (AD84): untouched it shows the
  // person's saved default for the agent (the API answers none of their files
  // when nothing is saved), and the create sends nothing.
  const fileScopeText = useFileScopeText();
  const savedFileScope = useAgentFileScope(projectId, selectedAgent, { enabled: filesRowShown && fileScope === undefined });
  const shownFileScope =
    fileScope !== undefined ? fileScope : savedFileScope.isSuccess ? savedFileScope.data.file_scope : undefined;
  const resetFileScope = useCallback(() => setFileScope(undefined), []);
  const filesSlot = useMemo(
    () =>
      filesRowShown
        ? {
            summary: shownFileScope === undefined ? tFileScope('label') : fileScopeText.value(shownFileScope),
            overridden: fileScope !== undefined,
            control: <FileScopeChoices projectId={projectId} value={shownFileScope} onChange={setFileScope} />,
            onReset: resetFileScope,
            resetLabel: tFileScope('resetDefault'),
          }
        : undefined,
    [filesRowShown, shownFileScope, fileScope, fileScopeText, projectId, resetFileScope, tFileScope],
  );

  const composer = (
    <ComposerChatInput
      cardClassName={COMPOSER_RAISED_CARD_CLASS}
      onSend={handleSend}
      onCommand={handleCommand}
      projectId={projectId}
      draftScope={draftScope}
      draftHandoffScope={onSend ? undefined : defaultSend.draftHandoffScope}
      // While the create runs, the sent message stays in the composer, locked,
      // with the spinner in the send slot. The session page then draws it as
      // the first turn. A refused send unlocks the same text for a retry.
      isSending={creating}
      onCancelSend={onSend ? undefined : defaultSend.cancelSend}
      disabled={creating}
      clearOnSend={false}
      autoFocus
      // Desktop: a hero composer floating mid-page has no column for a second
      // rail to align to, so the attach/agent/context controls ride on the
      // toolbar itself, ahead of the model selector, and the `/` menu opens
      // BELOW the card, into the empty lower half, instead of shoving the
      // heading up. Mobile: the toolbar is too narrow to hold them next to the
      // model selector — the labels overlap — so it uses the session page's
      // row beneath the card. The first chat docks the composer at the bottom
      // like a session does, so it keeps a session's defaults: the row
      // beneath, the menu above.
      underbarPlacement={firstChat || isMobile ? 'below' : 'inline'}
      slashMenuPlacement={firstChat ? 'above' : 'below'}
      placeholder={
        firstChat
          ? tFirstChat('placeholder')
          : tI18nHardcoded.raw(
              'autoFeaturesCoWorkerProjectLayoutProjectHomeJsxAttrPlaceholder115e6c2d',
            )
      }
      prefill={prefill}
      onAgentSelectionChange={setSelectedAgent}
      sandboxSlot={sandboxSlot}
      filesSlot={filesSlot}
      call={call}
      // A host's own `onSend` decides where a session goes; the first chat is the onboarding.
      toolbarSlot={
        onSend || firstChat ? undefined : (
          <SpacePicker projectId={projectId} value={selectedSpace} onChange={setSelectedSpace} />
        )
      }
    />
  );

  return (
    // A file dropped anywhere on the page attaches to the composer, as on a
    // session page.
    <ComposerDropZone className="bg-background relative flex min-h-0 flex-1 flex-col overflow-hidden lg:px-4.5">
      <ProjectHomeWallpaper />
      <SidebarToggle placement="floating" />
      <AccessRequestsBell
        requests={accessRequests.data?.requests ?? []}
        href={reviewHref(projectId)}
      />
      {/* Not while the project is in its first-chat era, and not over the
          onboarding wizard: onboarding owns those screens. The era starts when
          the wizard's exit starts the first chat and then stays for the
          browser's lifetime (`first-chat-store.ts`: "Onboarding starts it, and
          it stays" — `finish` runs only on sign-out), so a wizard exit (which
          stamps the project) can never be followed by the promo popping over
          the project page the user just asked for (KRTX-2635). On later
          projects, which the create flow stamps without a wizard, the era
          never starts and the promo shows as before. Not over the no-agent
          state either: that page has one job. */}
      {firstChatPending || !onboarded || noAgent || !HomeAnnouncement ? null : <HomeAnnouncement />}

      {/* What changed when a legacy account's workspaces became their own (C9). */}
      <div className="relative z-10 mx-auto flex w-full max-w-2xl flex-col gap-2 px-4 pt-14 empty:hidden">
        <SplitNoticeBanner workspaceId={projectId} />
      </div>

      {/* The way back to the setup page while a step is open: it floats at the
          bottom of the page, out of the composer's flow. Keyed: switching
          workspaces reuses this view, and each workspace counts its own steps.
          Not over the wizard: its apps step is the setup. */}
      {onboarding ? null : (
        <div className="pointer-events-none absolute inset-x-0 bottom-6 z-20 flex justify-center px-4 empty:hidden">
          <SetupBanner key={projectId} projectId={projectId} className="pointer-events-auto w-full max-w-xl" />
        </div>
      )}

      {/* No bubble or "Thinking" row is painted here on send. The page stays
          the welcome screen with the sentence held in the composer until the
          create resolves and the session route opens; the instant shell draws
          the first turn there (`useFirstPromptPreviewStore`). Painting the turn
          here left a slow or stuck create looking like a live session. */}
      {noAgentReason ? (
        <NoAgentHome
          reason={noAgentReason}
          repoUrl={projectRowQuery.data?.repo_url}
          branch={projectRowQuery.data?.default_branch}
          dashboardUrl={projectRowQuery.data?.dashboard_url}
        />
      ) : onboardingResolving && !wizardFinished ? null : onboarding && !wizardFinished && projectRowQuery.data ? (
        <Suspense fallback={null}>
          <WorkspaceOnboardingWizard
            projectId={projectId}
            project={projectRowQuery.data}
            onFinished={finishOnboarding}
            checkout={onboardingCheckout}
          />
        </Suspense>
      ) : firstChat ? (
        <Suspense fallback={null}>
          <FirstChat
            projectId={projectId}
            composer={composer}
            useCase={readOnboardingProfile(projectRowQuery.data).use_case}
            profileLoading={projectRowQuery.isPending}
            onPickStarter={applySuggestion}
          />
        </Suspense>
      ) : (
        <ProjectHomeWelcomeBody
          projectId={projectId}
          onPickSuggestion={applySuggestion}
          composer={composer}
        />
      )}
    </ComposerDropZone>
  );
}
