"use client";

import {
  connectorDerivedState,
  getDiscoverConnector,
  getSlackInstallation,
  getSlackMode,
  inviteWorkspaceMember,
  listConnectors,
  setWorkspaceOnboardingComplete,
  setWorkspaceOnboardingProfile,
  type AdminConnector,
  type DiscoverConnectorDetail,
  type KortixProject,
  type OnboardingProfile,
  type OnboardingUseCase,
} from "@kortix/sdk";
import { contract, FRESHNESS, qk, useTeamsInstall } from "@kortix/sdk/react";
import {
  ArrowRightIcon,
  MagnifyingGlassIcon,
  UserIcon,
} from "@phosphor-icons/react";
import { chalkColors } from "@kortix/shared";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { parseInviteEmails } from "../../access/access/invite-people-dialog";
import { useCatalog } from "../../customize/connectors/catalog/use-catalog";
import { useCatalogAutoload } from "../../customize/connectors/catalog/use-catalog-autoload";
import { appNameKey, catalogEntryFromDiscover, type CatalogEntry } from "../../customize/connectors/catalog/catalog-entry";
import { useTranslations } from "../../i18n";
import { ConnectorLogo } from "../../internal/connector-logo/connector-logo";
import { MicrosoftTeams } from "../../internal/icons/microsoft-teams";
import { Slack } from "../../internal/icons/slack";
import { SolidCheckIcon } from "../../internal/icons/solid-check-icon";
import { useCan } from "../../internal/lib/use-permission";
import { cn } from "../../internal/lib/utils";
import { Alert, AlertActions, AlertDescription } from "../../primitives/alert";
import { Button } from "../../primitives/button";
import { FadedScrollArea } from "../../primitives/faded-scroll-area";
import { Input } from "../../primitives/input";
import {
  InputGroupSearch,
  InputGroupSearchIcon,
  InputGroupSearchInput,
} from "../../primitives/input-group";
import { faviconUrlForHostname } from "../../lib/favicon";
import { track, type UiTrackProperties } from "../../lib/telemetry";
import { SessionDotMatrix } from "../../primitives/dot-matrix/session-dot-matrix";
import { Skeleton } from "../../primitives/skeleton";
import { UiLink } from "../../providers/ui-provider";
import {
  connectApp,
  connectMcpApp,
  connectionSlugFor,
  connectReturnUrl,
  McpSignInFailedError,
  McpSignInUnavailableError,
  onboardingConnectRoute,
} from "../projects/onboarding/connect-app";
import { ChatPending, PICK_GRID, PICK_SCROLLER, PickSkeletons } from "./onboarding-cover";
import {
  forgetDraftStep,
  forgetOnboardingDraft,
  holdInvites,
  readDraftAsked,
  readDraftStep,
  readHeldInvites,
  rememberDraftStep,
  sendHeldInvites,
} from "./onboarding-draft";
import { OnboardingFrame, SkipButton, StepActions } from "./onboarding-frame";
import { OnboardingOptions, USE_CASE_ICONS } from "./onboarding-options";
import {
  ASKED_BEFORE,
  forgetSignupChannel,
  onboardingAppIds,
  profileToSave,
  readOnboardingProfile,
  readOnboardingChat,
  readSignupSolo,
  resumedOnboardingStep,
  useCases,
  visibleOnboardingSteps,
  type OnboardingChat,
  type OnboardingStep,
} from "./workspace-onboarding-steps";

/**
 * The guided setup of a new workspace, before its first chat: who the team is,
 * where it talks, which tools the agents reach. Every answer is a real write
 * that the wizard waits for; a step a person skips stays "Not connected", never
 * "Connected". Finishing stamps the workspace onboarded
 * (`PATCH /workspaces/:id/onboarding`), then `onFinished` opens the first chat.
 * `onFinished(started, skipped)`: `started` is false when another tab or
 * member finished first, and the onboarding chat started there (KRTX-5732).
 * `skipped`: the person left through "Skip setup" before the last step
 * (KRTX-5545), so the first chat waits for them to send. A setup that ends on
 * a checkout offers no Skip setup: its last step is the trial card.
 *
 * With `checkout` the workspace opens only after the host's own checkout (the
 * signup trial): the last action goes there instead of stamping, invites wait
 * for it, and the host stamps the workspace when the person comes back paid.
 *
 * Completion is workspace-wide: the stamp ends the wizard for every member.
 * Answers already saved resume the wizard on any device; this browser also
 * comes back to the step it was on.
 */
export function WorkspaceOnboardingWizard(props: {
  projectId: string;
  project: KortixProject;
  onFinished: (started: boolean, skipped: boolean) => void;
  checkout?: OnboardingCheckout;
}) {
  return <WorkspaceOnboardingWizardState key={props.projectId} {...props} />;
}

function WorkspaceOnboardingWizardState({
  projectId,
  project,
  onFinished,
  checkout,
}: {
  projectId: string;
  project: KortixProject;
  onFinished: (started: boolean, skipped: boolean) => void;
  checkout?: OnboardingCheckout;
}) {
  const t = useTranslations("workspaceOnboarding");
  const savedProfile = readOnboardingProfile(project);
  const [step, setStep] = useState<OnboardingStep>(() =>
    resumedOnboardingStep(readDraftStep(projectId), savedProfile, readOnboardingChat()),
  );
  // The team chat `/signup` heard about. The browser holds it, so the server
  // render reads none and the client fills it in.
  const chat = useSyncExternalStore(noSubscription, readOnboardingChat, noChat);
  // Inviting is offered to a person who may invite members, unless `/signup`
  // heard they work alone.
  const solo = useSyncExternalStore(noSubscription, readSignupSolo, notSolo);
  // While the probe answers, the step counts: Apps never offers "Open
  // workspace" to a person the invite step is about to appear for.
  const invitePermission = useCan({ accountId: project.account_id }, "member.invite");
  const canInvite = invitePermission.allowed === true || invitePermission.isLoading;

  const apps = useWorkspaceApps(projectId);
  const finish = useFinish(projectId, onFinished, checkout);
  // The profile answer being saved. Held here: Skip setup waits for it, or its
  // reply would land after the stamp and put the unstamped row back in the cache.
  const [savingProfile, setSavingProfile] = useState<OnboardingUseCase | null>(null);
  // The apps picked on `apps`, in pick order; `connect` signs each one in.
  // An app is one name: the catalogue can hold a Kortix and a managed record
  // of the same app, and picking either picks that app once.
  const [picked, setPicked] = useState<CatalogEntry[]>([]);
  // Apps signed in on the connect step, by app name. The pick grid reads them
  // too: its catalogue data stays cached, so going back must still say Connected.
  const [signedIn, setSignedIn] = useState<ReadonlySet<string>>(() => new Set());
  const markSignedIn = (entry: CatalogEntry) =>
    setSignedIn((current) => new Set(current).add(appNameKey(entry.name)));
  // The app whose sign-in popup is open. Leaving the connect step then would
  // drop the popup's guard, so the step bar waits for it.
  const [connecting, setConnecting] = useState<string | null>(null);
  // Picks that still need a sign-in; one signed in here needs nothing more.
  const pending = picked.filter((entry) => !signedIn.has(appNameKey(entry.name)));
  const togglePicked = (entry: CatalogEntry) =>
    setPicked((current) =>
      current.some((item) => appNameKey(item.name) === appNameKey(entry.name))
        ? current.filter((item) => appNameKey(item.name) !== appNameKey(entry.name))
        : [...current, entry],
    );

  const steps = visibleOnboardingSteps({
    current: step,
    chat,
    invite: canInvite && !solo,
  });
  const index = steps.indexOf(step);
  // One event per step shown: the last one a person sent is where they left.
  const [askedHere] = useState(() => readDraftAsked(projectId));
  const asked = checkout ? ASKED_BEFORE : askedHere;
  const position = index + asked + 1;
  const total = steps.length + asked;
  useEffect(() => {
    track("onboarding_step_viewed", { step, position, total });
    // `position` and `total` settle as reads land; the step is what was viewed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);
  // Kept for a reload, and for the cover that draws this screen before it can.
  const signOut = checkout !== undefined;
  useEffect(() => {
    rememberDraftStep(projectId, step, { current: position - 1, total, asked, signOut });
  }, [projectId, step, position, total, asked, signOut]);
  const next = () => setStep(steps[Math.min(index + 1, steps.length - 1)]);
  // From the pick, the connect step is skipped when nothing is left to sign in.
  const afterApps =
    steps[index + 1] === "connect" && pending.length === 0 ? steps[index + 2] : steps[index + 1];

  const chatName = chat === "teams" ? t("chat.teams") : "Slack";
  const title =
    step === "chat" ? t("chat.title", { channel: chatName }) : t(`${step}.title`);
  // The question says enough on its own; the other steps say why they ask.
  const description =
    step === "profile"
      ? null
      : checkout && step === "invite"
        ? t("invite.trialDescription")
        : t(`${step}.description`);

  return (
    <OnboardingFrame
      data-testid="workspace-onboarding"
      step={step}
      title={title}
      description={description}
      progress={{
        current: index + asked,
        total,
        locked: asked,
        disabled: finish.busy || connecting !== null,
        onSelect: (target) => {
          const picked = steps[target - asked];
          setStep(picked === "connect" && pending.length === 0 ? "apps" : picked);
        },
      }}
      // The pick holds a grid of the whole catalogue: it gets room for three columns.
      wide={step === "apps"}
      onSignOut={checkout?.signOut}
      // Every step before the last can leave for the first chat; the last
      // step's own action does that. With a checkout, Sign out holds this
      // corner and the setup ends on its card.
      action={
        (step === "apps" ? !afterApps : index === steps.length - 1) ? null : (
          <SkipButton
            label={t("skipSetup")}
            disabled={finish.busy || connecting !== null || savingProfile !== null}
            onClick={() => void finish.run({ step, position, total })}
          />
        )
      }
    >
      {finish.error ? (
        <Alert variant="destructive" className="mb-6">
          <AlertDescription>{finish.error}</AlertDescription>
        </Alert>
      ) : null}
      {step === "profile" ? (
        <ProfileStep
          projectId={projectId}
          saved={savedProfile}
          saving={savingProfile}
          setSaving={setSavingProfile}
          locked={finish.busy}
          onSaved={next}
        />
      ) : step === "chat" ? (
        <ChatStep
          projectId={projectId}
          chat={chat ?? "slack"}
          apps={apps}
          locked={finish.busy}
          onNext={next}
        />
      ) : step === "apps" ? (
        <AppsStep
          projectId={projectId}
          useCase={savedProfile.use_case}
          apps={apps}
          picked={picked}
          pendingCount={pending.length}
          signedIn={signedIn}
          onToggle={togglePicked}
          finish={finish}
          onNext={afterApps ? () => setStep(afterApps) : undefined}
          // The invite step waits on the permission probe: Continue holds
          // until it answers, so a denial never lands on that step.
          nextPending={invitePermission.isLoading}
        />
      ) : step === "connect" ? (
        <ConnectStep
          projectId={projectId}
          apps={apps}
          picked={picked}
          signedIn={signedIn}
          onSignedIn={markSignedIn}
          connecting={connecting}
          setConnecting={setConnecting}
          finish={finish}
          onNext={index < steps.length - 1 ? next : undefined}
          nextPending={invitePermission.isLoading}
        />
      ) : (
        <InviteStep projectId={projectId} finish={finish} hold={Boolean(checkout)} />
      )}
    </OnboardingFrame>
  );
}

/**
 * The host's checkout the setup ends on. `open` goes there, or answers false
 * when there is none for this workspace: the setup then ends as usual.
 * `signOut` is the way out for a person who does not want to continue.
 */
export type OnboardingCheckout = {
  open: () => Promise<boolean>;
  signOut: () => void;
};

/** The stored chat never changes while the wizard is open. */
const noSubscription = () => () => {};
const noChat = (): OnboardingChat | null => null;
const notSolo = () => false;

type FinishView = {
  /** What the last action says: open the workspace, or start its trial. */
  label: string;
  /** What the trial asks for, under that action. */
  note: string | null;
  /** With the step it was pressed on: "Skip setup", reported once the stamp holds. */
  run: (skippedFrom?: UiTrackProperties) => Promise<void>;
  busy: boolean;
  error: string | null;
};

/**
 * Stamps the workspace onboarded, then opens it. Waited for: the wizard leaves
 * only once the server holds the stamp, so a refused write keeps the person on
 * the step with the reason. With a checkout, the person goes there first and
 * nothing is stamped here.
 */
function useFinish(
  projectId: string,
  onFinished: (started: boolean, skipped: boolean) => void,
  checkout: OnboardingCheckout | undefined,
): FinishView {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The browser's Back from the checkout can restore this page as it was left:
  // busy, with nothing running.
  useEffect(() => {
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) setBusy(false);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, []);
  const run = async (skippedFrom?: UiTrackProperties) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      // The page is leaving: it stays busy until it is gone.
      if (checkout && (await checkout.open())) return;
      const { onboarding_completed_now: started, ...updated } =
        await setWorkspaceOnboardingComplete(projectId, true);
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      // Before the new row closes this screen: `OnboardingCover` stands behind it.
      forgetDraftStep(projectId);
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      // No checkout after all: the invites that waited for it go out now.
      await sendHeldInvites(projectId);
      forgetSignupChannel();
      forgetOnboardingDraft(projectId);
      if (skippedFrom) track("onboarding_setup_skipped", skippedFrom);
      onFinished(started === true, skippedFrom !== undefined);
    } catch (cause) {
      setError(
        checkout ? t("finish.checkoutFailed") : t("finish.failed", { reason: errorText(cause) }),
      );
      setBusy(false);
    }
  };
  return {
    label: checkout ? t("finish.startTrial") : t("finish.cta"),
    note: checkout ? t("finish.trialNote") : null,
    run,
    busy,
    error,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * One question, one click: the pick is saved and the wizard moves on. The
 * answer is saved with the workspace; skipping is fine.
 */
function ProfileStep({
  projectId,
  saved,
  saving,
  setSaving,
  locked,
  onSaved,
}: {
  projectId: string;
  saved: OnboardingProfile;
  saving: OnboardingUseCase | null;
  setSaving: (useCase: OnboardingUseCase | null) => void;
  /** The setup is finishing: an answer saved now would land after the stamp. */
  locked: boolean;
  onSaved: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const pick = async (useCase: OnboardingUseCase) => {
    if (saving) return;
    setSaving(useCase);
    setError(null);
    try {
      // The answer is saved before the step moves on, and the cache takes the
      // server's copy, so a reload resumes from what the server holds.
      const updated = await setWorkspaceOnboardingProfile(
        projectId,
        profileToSave({ use_case: useCase, use_case_note: "", company_domain: "" }),
      );
      // A read already in flight would land after this and put the old row back.
      await queryClient.cancelQueries({
        queryKey: qk.project.summary(projectId),
      });
      queryClient.setQueryData(qk.project.summary(projectId), updated);
      onSaved();
    } catch (cause) {
      setError(t("profile.saveFailed", { reason: errorText(cause) }));
    } finally {
      setSaving(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <OnboardingOptions
        label={t("profile.title")}
        options={useCases.map((id) => ({ id, label: t(`useCases.${id}`), mark: USE_CASE_ICONS[id] }))}
        value={saved.use_case}
        saving={saving}
        disabled={locked}
        onPick={(id) => void pick(id)}
      />
      {error ? (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}
      <StepActions>
        <SkipButton disabled={saving !== null || locked} onClick={onSaved} />
      </StepActions>
    </div>
  );
}

/** A Teams install the bot can answer in: published, or one that never publishes. */
function teamsLive(
  install: { publishState?: string | null } | null | undefined,
): boolean {
  return Boolean(install) && (install?.publishState == null || install.publishState === "published");
}

/**
 * The team chat `/signup` was told about. Adding Kortix to it is the step's
 * one main action; the install runs in a new tab, and the step reads the
 * server's install when the person comes back, so a skipped step never reads
 * "Connected".
 */
function ChatStep({
  projectId,
  chat,
  apps,
  locked,
  onNext,
}: {
  projectId: string;
  chat: OnboardingChat;
  apps: AppsView;
  /** The setup is finishing: the step holds until it has. */
  locked: boolean;
  onNext: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  const teams = useTeamsInstall(chat === "teams" ? projectId : null);
  const refetchTeams = teams.refetch;
  useEffect(() => {
    if (chat !== "teams") return;
    const onFocus = () => void refetchTeams();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [chat, refetchTeams]);

  const done = chat === "slack" ? apps.slackInstalled : teamsLive(teams.data);
  const brand = chat === "teams" ? "Teams" : "Slack";
  // Slack's one-click install where this server has the Slack app; otherwise
  // the Channels page, which holds every other way to connect.
  const installUrl = chat === "slack" ? apps.slackInstallUrl : null;
  const label = installUrl
    ? t("chat.add", { channel: brand })
    : t("chat.setUp", { channel: brand });
  const Mark = chat === "teams" ? MicrosoftTeams : Slack;
  const name = chat === "teams" ? t("chat.teams") : "Slack";

  if (chat === "slack" ? apps.slackLoading : teams.isLoading) return <ChatPending skip={<SkipButton disabled={locked} onClick={onNext} />} />;
  if (done) {
    return (
      <>
        <ul>
          <AppRow
            logo={
              <span aria-hidden className="flex size-8 shrink-0 items-center justify-center">
                <Mark className="size-5" />
              </span>
            }
            name={name}
            meta={t("chat.meta")}
            done
            action={null}
          />
        </ul>
        <StepActions>
          <Button type="button" size="lg" className="hit-area-y-1 w-full gap-1.5" disabled={locked} onClick={onNext}>
            {t("continue")}
            <ArrowRightIcon className="size-4 shrink-0" />
          </Button>
        </StepActions>
      </>
    );
  }

  return (
    <StepActions className="mt-0">
      <Button asChild size="lg" className="hit-area-y-1 w-full gap-2">
        {installUrl ? (
          <a href={installUrl} target="_blank" rel="noopener noreferrer">
            <Mark className="size-4 shrink-0" />
            {label}
          </a>
        ) : (
          <UiLink
            href={`/workspaces/${projectId}/settings/connectors?scope=channels`}
            target="_blank"
            rel="noopener noreferrer"
          >
            <Mark className="size-4 shrink-0" />
            {label}
          </UiLink>
        )}
      </Button>
      <SkipButton disabled={locked} onClick={onNext} />
    </StepActions>
  );
}

type AppsView = {
  /** Until then, neither how Slack installs here nor whether it is in is known. */
  slackLoading: boolean;
  failed: boolean;
  connectors: AdminConnector[];
  slackInstalled: boolean;
  slackInstallUrl: string | null;
  refresh: () => void;
};

/** The workspace's connectors and its Slack install, from the Customize pages' cache entries. */
function useWorkspaceApps(projectId: string): AppsView {
  const connectorsQuery = useQuery({
    queryKey: qk.project.connectors(projectId),
    queryFn: () => listConnectors(projectId, { includeSchemas: false }),
    ...contract(FRESHNESS.connectors),
    refetchOnWindowFocus: true,
  });
  const slackInstall = useQuery({
    queryKey: ["channels", "slack-install", projectId],
    queryFn: () => getSlackInstallation(projectId),
    // The install runs in another tab: the return to this one must read it,
    // whatever the host's default staleness.
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const slackMode = useQuery({
    queryKey: ["channels", "slack-mode", projectId],
    queryFn: () => getSlackMode(projectId),
  });
  const connectors = connectorsQuery.data?.connectors ?? [];
  const slackInstalled = Boolean(slackInstall.data);
  return {
    slackLoading: slackInstall.isLoading || slackMode.isLoading,
    failed: connectorsQuery.isError || slackInstall.isError,
    connectors,
    slackInstalled,
    slackInstallUrl: slackMode.data?.oauth_available
      ? slackMode.data.install_url
      : null,
    refresh: () => {
      void connectorsQuery.refetch();
      void slackInstall.refetch();
    },
  };
}

function connectorState(
  connector: AdminConnector | undefined,
): "connected" | "missing" | "needs_account" {
  if (!connector) return "missing";
  const state = connectorDerivedState(connector);
  return state === "connected" ||
    (state === null && connector.status === "active")
    ? "connected"
    : "needs_account";
}

/** Team chats have their own step (from `/signup`) and their own page: never a tool row. */
const CHAT_APPS = new Set(["slack", "microsoft-teams", "microsoftteams", "teams", "telegram", "discord", "whatsapp"]);

/** Whether the step can sign this app in, in place: a team chat or an app with no one-click route never shows. */
function pickable(entry: CatalogEntry): boolean {
  return !CHAT_APPS.has(entry.slug.toLowerCase()) && onboardingConnectRoute(entry.connector) !== null;
}

/**
 * The server's installed profiles of an app, matched by kind: never a profile
 * that only shares its name. `installed` is the catalogue's list of the app's
 * installed connector slugs.
 */
function installedOf(
  entry: CatalogEntry,
  installed: readonly string[] | undefined,
  connectors: readonly AdminConnector[],
): AdminConnector[] {
  const slugSet = new Set(installed ?? entry.connector.installed ?? []);
  return connectors.filter(
    (connector) => connector.provider === entry.connector.kind && slugSet.has(connector.slug),
  );
}

/**
 * The profiles of the one way the connect step signs in (the same MCP URL, or
 * the managed app), so a retry never reuses another endpoint's profile. Older
 * servers list no per-way profiles; then every profile of the app counts.
 */
function wayInstalled(entry: CatalogEntry, detail: DiscoverConnectorDetail | undefined): string[] | undefined {
  const route = onboardingConnectRoute(entry.connector);
  const bare = (url: string | null | undefined) => url?.replace(/\/+$/, "");
  const way = detail?.variants?.find((variant) =>
    route?.kind === "mcp"
      ? variant.kind === "mcp" && bare(variant.url) === bare(route.url)
      : variant.kind === route?.kind,
  );
  // A newer server lists profiles per way: a way it does not list has none.
  if (detail?.variants?.some((variant) => variant.installed !== undefined)) return way?.installed ?? [];
  return detail?.installed;
}

/**
 * The pick: every app the step can sign in, in one searchable grid. The use
 * case's apps lead, then the catalogue in its own order. A click selects an
 * app; nothing is connected here. The next step (`connect`) signs each picked
 * app in. An app already connected reads Connected and cannot be picked.
 */
function AppsStep({ projectId, useCase, apps, picked, pendingCount, signedIn, onToggle, finish, onNext, nextPending = false }: {
  projectId: string;
  /** The first step's answer. Without one the catalogue leads. */
  useCase: OnboardingUseCase | undefined;
  apps: AppsView;
  picked: readonly CatalogEntry[];
  /** Picks that still need a sign-in. */
  pendingCount: number;
  /** Apps signed in on the connect step, by app name. */
  signedIn: ReadonlySet<string>;
  onToggle: (entry: CatalogEntry) => void;
  /** The step's one forward action opens the workspace through this, when it is the last step. */
  finish: FinishView;
  /** The next step, when this one is not the last. */
  onNext?: () => void;
  /** Whether the next step is still being decided. */
  nextPending?: boolean;
}) {
  const t = useTranslations("workspaceOnboarding");
  const [query, setQuery] = useState("");
  const catalog = useCatalog(projectId, query, { enabled: true, oneClick: true });
  const searching = catalog.activeQuery.length > 0;
  // The use case's apps lead the grid. An app the catalogue does not serve to
  // this workspace drops out.
  const forUseCase = useQueries({
    queries: onboardingAppIds(useCase).map((id) => ({
      queryKey: ["onboarding-app", projectId, id],
      queryFn: () => getDiscoverConnector(projectId, id),
      staleTime: 5 * 60_000,
      retry: false,
    })),
  });
  const leading = searching
    ? []
    : forUseCase.flatMap((result) => {
        if (!result.data?.item) return [];
        // The detail answer holds the installed profiles beside the item, per
        // way; the tile reads the profiles of the way the connect step uses.
        const entry = catalogEntryFromDiscover(result.data.item);
        const installed = wayInstalled(entry, result.data) ?? result.data.item.installed;
        return [catalogEntryFromDiscover({ ...result.data.item, installed })];
      });
  // Each app once, by name: the first record (the use case's, then the
  // catalogue's own order) stands for its twins.
  const seen = new Set<string>();
  // The picks lead while browsing, so each stays in view and one click undoes it.
  const shown = [...(searching ? [] : picked), ...leading, ...catalog.entries].filter((entry) => {
    if (!pickable(entry)) return false;
    const name = appNameKey(entry.name);
    return seen.has(name) ? false : (seen.add(name), true);
  });
  const loading = catalog.isLoading || (!searching && forUseCase.some((result) => result.isPending));
  const sentinelRef = useCatalogAutoload({
    // A failed page waits for "Show more apps" instead of retrying on its own.
    hasMore: catalog.hasMore && !catalog.isError,
    isLoadingMore: catalog.isLoadingMore,
    loadMore: catalog.loadMore,
  });
  const pickedNames = new Set(picked.map((entry) => appNameKey(entry.name)));

  return (
    <>
      {apps.failed || catalog.isError ? (
        <Alert variant="destructive" className="mb-4">
          <AlertDescription>{t("apps.readFailed")}</AlertDescription>
          <AlertActions>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                apps.refresh();
                catalog.refetch();
              }}
            >
              {t("tryAgain")}
            </Button>
          </AlertActions>
        </Alert>
      ) : null}
      <InputGroupSearch>
        <InputGroupSearchIcon>
          <MagnifyingGlassIcon />
        </InputGroupSearchIcon>
        <InputGroupSearchInput
          size="lg"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("apps.search")}
          aria-label={t("apps.search")}
        />
      </InputGroupSearch>
      {/* The grid scrolls in place, so Continue stays on screen with any number of apps. */}
      <FadedScrollArea fadeColor="from-background" rootClassName={PICK_SCROLLER} className="-mx-1 px-1">
        <div className={cn("pb-1", catalog.isRefreshing && "opacity-60 transition-opacity duration-fast")}>
          {loading ? (
            <PickSkeletons />
          ) : shown.length === 0 ? (
            <p className="text-muted-foreground py-10 text-center text-sm">
              {t("apps.noMatch", { query: catalog.activeQuery })}
            </p>
          ) : (
            <ul aria-label={t("apps.title")} className={PICK_GRID}>
              {shown.map((entry) => {
                const connected =
                  signedIn.has(appNameKey(entry.name)) ||
                  installedOf(entry, undefined, apps.connectors).some(
                    (connector) => connectorState(connector) === "connected",
                  );
                return (
                  <li key={entry.key}>
                    <AppTile
                      entry={entry}
                      selected={pickedNames.has(appNameKey(entry.name))}
                      connected={connected}
                      onToggle={() => onToggle(entry)}
                    />
                  </li>
                );
              })}
            </ul>
          )}
          <div ref={sentinelRef} aria-hidden className="h-px" />
          {catalog.isLoadingMore ? (
            <div className="flex justify-center py-3">
              <SessionDotMatrix size={14} />
            </div>
          ) : catalog.hasMore && !loading ? (
            // The fallback when the scroll marker cannot load the next page.
            <div className="flex justify-center py-3">
              <Button type="button" variant="outline" onClick={() => catalog.loadMore()}>
                {t("apps.loadMore")}
              </Button>
            </div>
          ) : null}
        </div>
      </FadedScrollArea>
      {onNext ? (
        <StepActions>
          <Button
            type="button"
            size="lg"
            className="hit-area-y-1 w-full gap-1.5"
            disabled={nextPending || finish.busy}
            aria-busy={nextPending || undefined}
            onClick={onNext}
          >
            {nextPending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
            {pendingCount > 0 ? t("apps.continueWith", { count: pendingCount }) : t("continue")}
            {nextPending ? null : <ArrowRightIcon className="size-4 shrink-0" />}
          </Button>
        </StepActions>
      ) : (
        <FinishActions finish={finish} />
      )}
    </>
  );
}

/**
 * One app in the pick grid: its logo and name, the whole tile one toggle. A
 * picked tile draws the foreground border and the check; a connected one reads
 * Connected and takes no click.
 */
function AppTile({ entry, selected, connected, onToggle }: {
  entry: CatalogEntry;
  selected: boolean;
  connected: boolean;
  onToggle: () => void;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <button
      type="button"
      aria-pressed={connected ? undefined : selected}
      aria-disabled={connected || undefined}
      onClick={connected ? undefined : onToggle}
      className={cn(
        "bg-popover flex h-12 w-full items-center gap-2.5 rounded-lg border px-2.5 text-left transition-colors duration-fast outline-none",
        "focus-visible:ring-ring/50 focus-visible:ring-[3px]",
        connected
          ? "cursor-default"
          : selected
            ? "border-foreground bg-muted"
            : "hover:bg-accent cursor-pointer",
      )}
    >
      <ConnectorLogo source={{ icon: entry.icon }} size="md" />
      {/* A connected app says so under its name, so the name keeps its width. */}
      <span className="flex min-w-0 flex-1 flex-col">
        <span className={cn("text-foreground text-sm", connected ? "truncate" : "line-clamp-2 leading-tight")}>
          {entry.name}
        </span>
        {connected ? (
          <span className="text-muted-foreground truncate text-xs leading-tight">{t("connected")}</span>
        ) : null}
      </span>
      {connected ? null : selected ? (
        <SolidCheckIcon aria-hidden className="text-foreground size-4 shrink-0" />
      ) : null}
    </button>
  );
}

/**
 * The picked apps, each signed in from its own row in a popup, in place. A row
 * reads "Connected" only from the server's installed profile of that app,
 * matched by kind, or from a sign-in that finished here.
 */
function ConnectStep({
  projectId, apps, picked, signedIn, onSignedIn, connecting, setConnecting, finish, onNext, nextPending = false,
}: {
  projectId: string;
  apps: AppsView;
  picked: readonly CatalogEntry[];
  signedIn: ReadonlySet<string>;
  onSignedIn: (entry: CatalogEntry) => void;
  /** The app whose popup is open; the wizard holds it so it outlives this step. */
  connecting: string | null;
  setConnecting: (key: string | null) => void;
  finish: FinishView;
  onNext?: () => void;
  nextPending?: boolean;
}) {
  const t = useTranslations("workspaceOnboarding");
  const installedDetails = useQueries({
    queries: picked.map((entry) => ({
      queryKey: ["onboarding-installed", projectId, entry.connector.id, apps.connectors],
      queryFn: () => getDiscoverConnector(projectId, entry.connector.id),
      staleTime: 0,
    })),
  });
  const [failures, setFailures] = useState<Record<string, string>>({});
  // Rows whose sign-in finished here: Connected at once, before the server's
  // connector list catches up with the tool sync.
  // The connector slug a first attempt chose, so a retry reuses the connector
  // it created instead of adding a second one.
  const chosenSlugs = useRef<Record<string, string>>({});
  // The MCP connector a first attempt added, so a retry signs that one in
  // before the server's installed list has caught up.
  const createdSlugs = useRef<Record<string, string>>({});

  const connect = (entry: CatalogEntry, existing: AdminConnector | undefined) => {
    const route = onboardingConnectRoute(entry.connector);
    if (connecting || !route) return;
    const key = entry.key;
    const slug =
      existing?.slug ??
      connectionSlugFor(
        route,
        chosenSlugs.current[key],
        apps.connectors.map((connector) => connector.slug),
      );
    chosenSlugs.current[key] = slug;
    setConnecting(key);
    setFailures(({ [key]: _dropped, ...rest }) => rest);
    // Both routes open the sign-in popup inside this click, before any request.
    const flow =
      route.kind === "composio"
        ? connectApp(
            {
              projectId,
              app: { slug: route.slug, name: route.name, provider: "composio" },
              connectorSlug: slug,
              created: Boolean(existing),
            },
            undefined,
            apps.refresh,
          )
        : connectMcpApp(
            {
              projectId,
              app: { name: route.name, url: route.url },
              existingSlug: existing?.slug ?? createdSlugs.current[key],
              connectorSlug: slug,
              takenSlugs: apps.connectors.map((connector) => connector.slug),
              returnUrl: connectReturnUrl(window.location.origin),
            },
            undefined,
            (created) => {
              createdSlugs.current[key] = created;
              apps.refresh();
            },
          );
    flow
      .then(() => onSignedIn(entry))
      .catch((cause: unknown) => {
        const message = errorText(cause);
        // Closing the popup is the person changing their mind, not a failure.
        if (/popup closed/i.test(message)) return;
        const shown =
          cause instanceof McpSignInUnavailableError
            ? t("apps.signInUnavailable", { name: entry.name })
            : cause instanceof McpSignInFailedError
              ? t("apps.signInFailed", { name: entry.name })
              : message;
        setFailures((current) => ({ ...current, [key]: shown }));
      })
      .finally(() => {
        setConnecting(null);
        apps.refresh();
      });
  };

  return (
    <>
      <ul className="flex flex-col gap-2">
        {picked.map((entry, index) => {
          const installed = installedOf(entry, wayInstalled(entry, installedDetails[index]?.data), apps.connectors);
          const done =
            signedIn.has(appNameKey(entry.name)) ||
            installed.some((connector) => connectorState(connector) === "connected");
          return (
            <AppRow
              key={entry.key}
              name={entry.name}
              meta=""
              logo={<ConnectorLogo source={{ icon: entry.icon }} size="md" />}
              done={done}
              error={failures[entry.key]}
              action={
                <Button
                  type="button"
                  variant="outline"
                  // A popup opened while the setup finishes would outlive the wizard.
                  disabled={connecting !== null || finish.busy}
                  aria-busy={connecting === entry.key || undefined}
                  aria-label={t("apps.connectName", { name: entry.name })}
                  onClick={() => connect(entry, installed[0])}
                >
                  {connecting === entry.key ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
                  {t("apps.connect")}
                </Button>
              }
            />
          );
        })}
      </ul>
      {onNext ? (
        <StepActions>
          <Button
            type="button"
            size="lg"
            className="hit-area-y-1 w-full gap-1.5"
            // An open sign-in popup finishes, or fails out loud, before the step changes.
            disabled={nextPending || connecting !== null || finish.busy}
            aria-busy={nextPending || undefined}
            onClick={onNext}
          >
            {nextPending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
            {t("continue")}
            {nextPending ? null : <ArrowRightIcon className="size-4 shrink-0" />}
          </Button>
        </StepActions>
      ) : (
        <FinishActions finish={finish} disabled={connecting !== null} />
      )}
    </>
  );
}

/** The last step's one forward action: open the workspace or start its trial. The wizard shows the reason when that fails. */
function FinishActions({ finish, disabled = false }: { finish: FinishView; disabled?: boolean }) {
  return (
    <StepActions>
      <Button
        type="button"
        size="lg"
        className="hit-area-y-1 w-full gap-1.5"
        disabled={finish.busy || disabled}
        aria-busy={finish.busy || undefined}
        onClick={() => void finish.run()}
      >
        {finish.busy ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
        {finish.label}
        {finish.busy ? null : <ArrowRightIcon className="size-4 shrink-0" />}
      </Button>
      {finish.note ? <p className="text-muted-foreground text-center text-xs">{finish.note}</p> : null}
    </StepActions>
  );
}

/**
 * Invite teammates by email: one field, several emails. Each email is one
 * `POST /workspaces/:id/members` as a member; a row lists every invite the
 * server took. An email that failed stays in the field with the reason, so a
 * fix is one more click. Opening the workspace never waits on an invite.
 * `hold`: nobody is emailed yet; the browser keeps the list until the trial
 * has started (`sendHeldInvites`).
 */
function InviteStep({ projectId, finish, hold }: { projectId: string; finish: FinishView; hold: boolean }) {
  const t = useTranslations("workspaceOnboarding");
  const [draft, setDraft] = useState("");
  const [sent, setSent] = useState<string[]>(() => (hold ? readHeldInvites(projectId) : []));
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const send = async () => {
    if (sending) return;
    const { emails, rest } = parseInviteEmails(draft, sent);
    if (rest) {
      setError(t("invite.invalid", { value: rest }));
      return;
    }
    if (emails.length === 0) {
      setError(draft.trim() ? t("invite.already") : t("invite.empty"));
      return;
    }
    if (hold && holdInvites(projectId, [...sent, ...emails])) {
      setSent((current) => [...current, ...emails]);
      setDraft("");
      setError(null);
      return;
    }
    setSending(true);
    setError(null);
    const results = await Promise.allSettled(
      emails.map((email) => inviteWorkspaceMember(projectId, { email, role: "member" })),
    );
    const ok = emails.filter((_, index) => results[index]?.status === "fulfilled");
    const failed = emails.flatMap((email, index) => {
      const result = results[index];
      return result?.status === "rejected" ? [{ email, reason: errorText(result.reason) }] : [];
    });
    setSent((current) => [...current, ...ok]);
    setDraft(failed.map((failure) => failure.email).join(", "));
    setError(
      failed.length > 0
        ? failed.map((failure) => t("invite.failed", { email: failure.email, reason: failure.reason })).join(" ")
        : null,
    );
    setSending(false);
  };

  return (
    <>
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          void send();
        }}
      >
        <Input
          type="text"
          inputMode="email"
          autoComplete="off"
          aria-label={t("invite.label")}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? "workspace-onboarding-invite-error" : undefined}
          placeholder={t("invite.placeholder")}
          value={draft}
          disabled={sending}
          onChange={(event) => {
            setDraft(event.target.value);
            if (error) setError(null);
          }}
          className="flex-1"
        />
        <Button
          type="submit"
          variant="outline"
          disabled={sending || !draft.trim()}
          aria-busy={sending || undefined}
          // The field's height, not the button ladder's: the two read as one control.
          className="h-auto shrink-0 gap-1.5 self-stretch py-0"
        >
          {sending ? <SessionDotMatrix size={14} className="shrink-0" /> : null}
          {t("invite.send")}
        </Button>
      </form>
      {error ? (
        <p id="workspace-onboarding-invite-error" role="alert" className="text-kortix-red mt-2 text-xs">
          {error}
        </p>
      ) : null}
      {sent.length > 0 ? (
        <ul className="mt-4 flex flex-col gap-2">
          {sent.map((email) => (
            <AppRow
              key={email}
              logo={<InviteeMark email={email} />}
              name={email}
              meta={t(hold ? "invite.heldMeta" : "invite.meta")}
              done
              doneLabel={t(hold ? "invite.added" : "invite.sent")}
              action={null}
            />
          ))}
        </ul>
      ) : null}
      <FinishActions finish={finish} />
    </>
  );
}

/**
 * The favicon of the teammate's email domain, their company's mark. The
 * favicon service answers a domain it does not know with a 16px placeholder;
 * that, or a failed load, shows a solid person on the email's own chalk
 * color instead.
 */
function InviteeMark({ email }: { email: string }) {
  const [missing, setMissing] = useState(false);
  const domain = email.slice(email.lastIndexOf("@") + 1);
  const chalk = chalkColors(email);
  return (
    <span
      aria-hidden
      className="bg-muted flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-lg"
      style={missing ? { backgroundColor: chalk.background, color: chalk.foreground } : undefined}
    >
      {missing ? (
        <UserIcon weight="fill" className="size-4" />
      ) : (
        <img
          src={faviconUrlForHostname(domain)}
          alt=""
          referrerPolicy="no-referrer"
          className="size-full object-cover"
          onLoad={(event) => {
            if (event.currentTarget.naturalWidth <= 16) setMissing(true);
          }}
          onError={() => setMissing(true)}
        />
      )}
    </span>
  );
}

function AppRow({
  logo,
  name,
  meta,
  done,
  doneLabel,
  error,
  action,
}: {
  logo: React.ReactNode;
  name: string;
  meta: string;
  done: boolean;
  /** What a done row says. Default "Connected". */
  doneLabel?: string;
  error?: string;
  action: React.ReactNode;
}) {
  const t = useTranslations("workspaceOnboarding");
  return (
    <li className="bg-popover flex items-center gap-3 rounded-xl border px-3 py-2.5">
      {logo}
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-foreground truncate text-sm font-medium">{name}</span>
        {error || meta ? (
          <span
            role={error ? "alert" : undefined}
            className={cn(
              "text-xs",
              error ? "text-kortix-red text-pretty" : "text-muted-foreground truncate",
            )}
            title={error ?? meta}
          >
            {error ?? meta}
          </span>
        ) : null}
      </div>
      {done ? (
        <span role="status" className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
          <StatusMark done />
          {doneLabel ?? t("connected")}
        </span>
      ) : (
        action
      )}
    </li>
  );
}

/** Done: the green check. Not done: an empty dashed ring, never a check. */
function StatusMark({ done }: { done: boolean }) {
  return done ? (
    <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
  ) : (
    <span
      aria-hidden
      className="border-muted-foreground size-4 shrink-0 rounded-full border border-dashed"
    />
  );
}
