'use client';

import { uiRoutes } from '../../../lib/routes';
import {
  CATEGORY_CAUSE,
  CATEGORY_CAUSE_FALLBACK,
  CATEGORY_NEXT,
  MEMBER_LABEL,
  MEMBER_TEXT,
  MEMBER_TONE,
  SEVERITY_LABEL,
  SEVERITY_TONE,
  describeSandboxSeverity,
} from './sandbox-health';

import { useSandboxHealth, useSandboxRecovery } from './sandbox-health';

import { useLocale, useTranslations } from '../../../i18n';
import { UiLink as Link } from '../../../providers/ui-provider';

import { Button } from '../../../primitives/button';
import Loading from '../../../primitives/loading';
import {
  type SandboxAlertSeverity,
  resolveSandboxAlertSeverity,
  selectCurrentSandboxFailure,
  selectSandboxStatus,
} from './sandbox-alert-state';
import { FooterAlertCard, FooterAlertText, type FooterAlert } from './footer-alert-button';
import { PROJECT_ACTIONS } from '../../../internal/lib/project-actions';
import { timeAgo } from '../../../internal/lib/relative-time';
import { useProjectPageCans } from '../../../internal/lib/use-project-can';
import { type ProjectSandboxHealth } from '@kortix/sdk';
import { CubeIcon } from '@phosphor-icons/react';

/** What it stops, then why it failed and, when the buttons do not say it, what to change first. */
function SandboxAlertFacts({ health, severity, canRecover }: { health: ProjectSandboxHealth; severity: SandboxAlertSeverity; canRecover: boolean }) {
  const failure = selectCurrentSandboxFailure(health);
  const category = failure?.error_category ?? 'unknown';
  return (
    <FooterAlertText>
      {describeSandboxSeverity(severity, selectSandboxStatus(health))}
      {/* The reader-facing cause. `failure.error` itself never reaches this card: it is a
          build-machine path nobody here can act on, and it lives in Details beside the full log. */}
      {failure && ` ${CATEGORY_CAUSE[category] ?? CATEGORY_CAUSE_FALLBACK}`}
      {canRecover && failure && CATEGORY_NEXT[category] ? ` ${CATEGORY_NEXT[category]}` : null}
    </FooterAlertText>
  );
}

function SandboxAlertContent({
  projectId,
  health,
  severity,
  since,
  onDone,
}: {
  projectId: string;
  health: ProjectSandboxHealth;
  severity: SandboxAlertSeverity;
  since: string;
  /** The person moved on to the page that fixes it: the popover closes. */
  onDone: () => void;
}) {
  const tI18nHardcoded = useTranslations('hardcodedUi');
  // Sandbox templates is a section of the Customize bar's Settings tab now, so
  // "Details" is a route, not an overlay open — and every "Details" below is an
  // anchor rather than a handler. `router.push` would run the RSC fetch cold at
  // click time, and that fetch degrades into a full document load whenever it
  // answers wrong. This card only renders when the project is already
  // unhealthy, which is the worst moment to reboot the SPA.
  // The Settings overlay's Sandbox templates tab, via its deep-link route —
  // the config page this pointed at was retired on 2026-09-02.
  const sandboxSectionHref = uiRoutes().sandboxSettings(projectId);
  const { retry, fixWithAgent } = useSandboxRecovery(projectId);
  // The alert TEXT is information a plain member needs — "new sessions can't
  // start until this image builds" explains why the composer is refusing them.
  // Its CONTROLS are not: "Details" routes into Customize → Settings → Sandbox
  // (project.settings.write) and both recovery actions rebuild the project's
  // image (project.sandbox.write). Neither leaf is in the member floor role, so
  // for a member every one of those buttons was a "forbidden" waiting to
  // happen. Hidden on a RECEIVED denial only, one batched probe for both.
  const caps = useProjectPageCans(projectId);
  const canOpenDetails = caps[PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE]?.allowed !== false;
  const canRecover = caps[PROJECT_ACTIONS.PROJECT_SANDBOX_WRITE]?.allowed !== false;
  const status = selectSandboxStatus(health);
  const failure = selectCurrentSandboxFailure(health);
  // Server-derived, and deliberately not re-derived here: the agent only helps
  // with repo-editable failures, and its fix session itself needs a bootable
  // sandbox — the very thing the failure may have denied. The API gates on
  // exactly this and answers 409 otherwise.
  const canFixWithAgent = status?.fix_with_agent_available ?? false;

  // The single Details control. An outline Button, not text: it is the one
  // escape hatch on this card and it has to look like something you can press.
  const detailsButton = canOpenDetails && sandboxSectionHref ? (
    <Button asChild variant="outline">
      <Link href={sandboxSectionHref} prefetch onClick={onDone}>
        {tI18nHardcoded.raw('i18nComplete.text45989de49fb7')}
      </Link>
    </Button>
  ) : null;

  // Nothing here is filled unless it is THE move. With an agent fix available
  // that is "Fix with agent" and the rebuild drops to outline; without it the
  // rebuild IS the move and takes the fill. It used to be `outline` in both
  // cases, which left the card with no focal point at all — the reader's one
  // action looked exactly like the navigation beside it.
  const recovery =
    severity !== 'building' && canRecover
      ? {
          fix: canFixWithAgent,
          retryVariant: canFixWithAgent ? ('outline' as const) : ('default' as const),
        }
      : null;

  const hasTray = Boolean(recovery) || Boolean(detailsButton);

  return (
    <FooterAlertCard
      tone={SEVERITY_TONE[severity]}
      icon={severity === 'building' ? <Loading variant="spokes" /> : <CubeIcon />}
      label={SEVERITY_LABEL[severity]}
      aside={since}
      // Both gates shut: no buttons, so a member sees a clean informational card.
      actions={hasTray ? (
        <>
          {recovery?.fix && (
            <Button
              disabled={fixWithAgent.isPending}
              onClick={() => fixWithAgent.mutate(undefined, { onSuccess: onDone })}
            >
              {fixWithAgent.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
              {tI18nHardcoded.raw('autoFeaturesCoWorkerProjectSidebarFooterProjectSandboxAlertJsxe7d8ac75')}
            </Button>
          )}
          {recovery ? (
            <Button
              variant={recovery.retryVariant}
              disabled={retry.isPending}
              onClick={() => retry.mutate(failure?.template_slug)}
            >
              {retry.isPending ? <Loading className="size-3.5 shrink-0" /> : null}
              {tI18nHardcoded.raw('autoFeaturesCoWorkerProjectSidebarFooterProjectSandboxAlertJsx8794c0a3')}
            </Button>
          ) : null}
          {detailsButton}
        </>
      ) : null}
    >
      <SandboxAlertFacts health={health} severity={severity} canRecover={canRecover} />
    </FooterAlertCard>
  );
}

/**
 * The sandbox image's state as a footer alert: red while the build fails,
 * orange while part of it is down, neutral while it builds. Null while it is
 * healthy.
 */
export function useSandboxAlert(projectId: string, close: () => void): FooterAlert | null {
  const locale = useLocale();
  const { data } = useSandboxHealth(projectId);
  const caps = useProjectPageCans(projectId);
  const severity = resolveSandboxAlertSeverity(data);
  if (!severity || !data) return null;

  const details = caps[PROJECT_ACTIONS.PROJECT_SETTINGS_WRITE];
  const write = caps[PROJECT_ACTIONS.PROJECT_SANDBOX_WRITE];
  // Wait for the verdict: a member must never see the operator card flash
  // before it swaps to the member one.
  if (details?.isLoading || write?.isLoading) return null;
  const isOperator = details?.allowed !== false || write?.allowed !== false;

  if (!isOperator) {
    const label = MEMBER_LABEL[severity];
    const text = MEMBER_TEXT[severity];
    const tone = MEMBER_TONE[severity];
    if (!label || !text || !tone) return null;
    return {
      key: 'sandbox',
      tone,
      label,
      card: (
        <FooterAlertCard tone={tone} icon={severity === 'building' ? <Loading variant="spokes" /> : <CubeIcon />} label={label}>
          <FooterAlertText>{text}</FooterAlertText>
        </FooterAlertCard>
      ),
    };
  }

  // Always dated: an undated error reads as a live one.
  const failure = selectCurrentSandboxFailure(data);
  const since = failure ? timeAgo(failure.finished_at ?? failure.started_at, locale) : '';
  return {
    key: 'sandbox',
    tone: SEVERITY_TONE[severity],
    label: SEVERITY_LABEL[severity],
    card: <SandboxAlertContent projectId={projectId} health={data} severity={severity} since={since} onDone={close} />,
  };
}
