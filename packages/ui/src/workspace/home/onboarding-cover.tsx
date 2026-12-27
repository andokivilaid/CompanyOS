"use client";

import { getProject } from "@kortix/sdk";
import { contract, qk } from "@kortix/sdk/react";
import { ArrowRightIcon, MagnifyingGlassIcon } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";

import { useTranslations } from "../../i18n";
import { Button } from "../../primitives/button";
import { InputGroupSearch, InputGroupSearchIcon, InputGroupSearchInput } from "../../primitives/input-group";
import { Skeleton } from "../../primitives/skeleton";
import { forgetDraftStep, parseDraft, readDraftText, subscribeDraft } from "./onboarding-draft";
import { OnboardingFrame, SkipButton, StepActions } from "./onboarding-frame";
import { readOnboardingChat, readSignupSolo, type OnboardingStep } from "./workspace-onboarding-steps";

/** The grid of the apps step: one size while it loads and after. */
export const PICK_GRID = "grid grid-cols-2 gap-2 sm:grid-cols-3";
export const PICK_SCROLLER = "mt-3 h-[min(24rem,calc(100dvh-24rem))] min-h-32";
const PICK_SKELETONS = 12;

export function PickSkeletons() {
  const t = useTranslations("workspaceOnboarding");
  return (
    <div aria-label={t("apps.loading")} className={PICK_GRID}>
      {Array.from({ length: PICK_SKELETONS }, (_, position) => (
        <Skeleton key={position} className="h-12 w-full" />
      ))}
    </div>
  );
}

/** The chat step until the server says how Slack installs here, or that it is in. */
export function ChatPending({ skip }: { skip: ReactNode }) {
  return (
    <StepActions className="mt-0">
      <Skeleton className="h-9 w-full" />
      {skip}
    </StepActions>
  );
}

/**
 * What the wizard will show first, before its workspace has loaded. The two
 * steps a new person's wizard can start on are drawn as they look while they
 * load, so the wizard takes over without a change on screen. Any other step
 * draws the top of the screen alone.
 */
function useOpeningStep(step: OnboardingStep, trial: boolean) {
  const t = useTranslations("workspaceOnboarding");
  if (step === "chat") {
    return {
      step,
      title: t("chat.title", { channel: readOnboardingChat() === "teams" ? t("chat.teams") : "Slack" }),
      description: t("chat.description"),
      children: <ChatPending skip={<SkipButton onClick={noop} />} />,
    };
  }
  if (step !== "apps" && step !== "connect") return { step, title: "", children: null };
  // A person who works alone is asked for no teammates: the apps are their last step.
  const last = readSignupSolo();
  return {
    step: "apps",
    title: t("apps.title"),
    description: t("apps.description"),
    wide: true,
    children: (
      <div>
        <InputGroupSearch>
          <InputGroupSearchIcon>
            <MagnifyingGlassIcon />
          </InputGroupSearchIcon>
          <InputGroupSearchInput size="lg" readOnly value="" placeholder={t("apps.search")} />
        </InputGroupSearch>
        <div className={`${PICK_SCROLLER} overflow-hidden`}>
          <PickSkeletons />
        </div>
        <StepActions>
          <Button type="button" size="lg" className="w-full gap-1.5">
            {last ? t(trial ? "finish.startTrial" : "finish.cta") : t("continue")}
            <ArrowRightIcon className="size-4 shrink-0" />
          </Button>
          {last && trial ? <p className="text-muted-foreground text-center text-xs">{t("finish.trialNote")}</p> : null}
        </StepActions>
      </div>
    ),
  };
}

/** The wizard is up long before this. Past it, whatever is under the cover is what the person needs to see. */
const COVER_MS = 8_000;
const noDraft = () => null;
const noop = () => {};

/**
 * Holds the setup screen while a workspace that is still in its setup opens:
 * after the create, on a reload, and back from the checkout. The workspace's
 * own shell (sidebar, empty home) paints before the wizard can, and reads as
 * a setup that finished and then started again.
 *
 * Mount it above the workspace routes and their loading screens, on the
 * workspace's home only, so one cover stands the whole way. It shows only where
 * this browser has a setup underway (`onboarding-draft.ts`), and draws that
 * step's own screen. The wizard is a dialog, so it opens on top; nothing has to
 * take the cover down for it. The wizard forgets the step before it closes, so
 * the cover is gone by then. Onboarded, refused or slow: it goes too.
 */
export function OnboardingCover({ projectId }: { projectId: string }) {
  const draft = useSyncExternalStore(subscribeDraft, () => readDraftText(projectId), noDraft);
  const { step, bar } = parseDraft(draft);
  // Watches the row the workspace's own shell reads; it never fetches itself.
  const project = useQuery({
    queryKey: qk.project.summary(projectId),
    queryFn: () => getProject(projectId),
    ...contract("config"),
    enabled: false,
  });
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), COVER_MS);
    return () => clearTimeout(timer);
  }, []);
  const opening = useOpeningStep(step ?? "apps", bar?.signOut === true);
  const onboarded = Boolean(project.data?.metadata?.onboarding_completed_at);
  useEffect(() => {
    if (onboarded) forgetDraftStep(projectId);
  }, [onboarded, projectId]);
  if (!step || !bar || late || onboarded || project.isError) return null;
  return (
    <OnboardingFrame
      still
      data-testid="workspace-onboarding-cover"
      progress={{ current: bar.current, total: bar.total, onSelect: noop }}
      onSignOut={bar.signOut ? noop : undefined}
      {...opening}
    />
  );
}
