'use client';

import { CheckCircleIcon } from '@phosphor-icons/react';
import { getSlackMode, type AdminConnector } from '@kortix/sdk';
import { useProjectAccountId } from '@kortix/sdk/react';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { connectorHref } from '../../customize/connectors/connector-routes';
import { SetCredentialModal } from '../../customize/sections/connectors-view';
import { ProjectSecretDialog } from '../../customize/sections/view/secrets-view';
import { useTranslations } from '../../i18n';
import { useAddAccount } from '../../internal/hooks/connectors/use-add-account';
import { SolidCheckIcon } from '../../internal/icons/solid-check-icon';
import { PROJECT_ACTIONS } from '../../internal/lib/project-actions';
import { useProjectCan } from '../../internal/lib/use-project-can';
import { cn } from '../../lib/utils';
import { Button } from '../../primitives/button';
import { EmptyState } from '../../primitives/empty-state';
import { EmptyArt } from '../../primitives/empty-art';
import { ErrorState } from '../../primitives/error-state';
import { Modal, ModalContent, ModalDescription, ModalHeader, ModalTitle } from '../../primitives/modal';
import { Progress } from '../../primitives/progress';
import { Skeleton } from '../../primitives/skeleton';
import { UiLink as Link, useUiSearchParams } from '../../providers/ui-provider';
import type { SetupStep } from './setup-steps';
import { snoozeSetupBanner } from './setup-banner-snooze';
import { useSetupSteps } from './use-setup-steps';
import { useSkippedConnectors } from './skipped-connectors';
import { StepLogo, StepLogoStack, useStepCopy } from './setup-step-visuals';
export { StepLogo, StepLogoStack, useStepCopy } from './setup-step-visuals';

/** While a step is open, read it again this often: the person may finish it in another tab. */
const OPEN_STEP_POLL_MS = 5_000;

/**
 * `/workspaces/<id>/setup`: every step of a workspace's setup that only a
 * person can do, in one modal over the workspace. The route keeps its URL:
 * the web app intercepts it (`@modal/(.)setup`) over the page it was opened
 * from, and a direct load draws it over the workspace home. `kortix onboard`
 * opens that URL instead of printing a link per step, and `kortix onboard
 * --wait` continues when every row is done. A missing model never reaches
 * this modal: the workspace shell shows "Connect a model" first (`ProjectShell`).
 */
export function WorkspaceSetupModal({ projectId, onClose }: { projectId: string; onClose: () => void }) {
  const t = useTranslations('workspaceSetup');
  const params = useUiSearchParams();
  const accountId = useProjectAccountId(projectId);
  const canConnect =
    useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_CONNECTOR_WRITE, { accountId }).allowed === true;
  const canSetSecrets = useProjectCan(projectId, PROJECT_ACTIONS.PROJECT_SECRET_WRITE).allowed === true;

  const { steps, usesSlack, loading, failed, refresh } = useSetupSteps(projectId, {
    slackRequested: params.get('slack') === '1',
    pollMs: OPEN_STEP_POLL_MS,
  });
  // The same cache entry as the Channels page (`useSlackMode`).
  const slackModeQuery = useQuery({
    queryKey: ['channels', 'slack-mode', projectId],
    queryFn: () => getSlackMode(projectId),
    enabled: usesSlack,
    staleTime: 60_000,
  });
  const { skipped, skip, restore } = useSkippedConnectors(projectId);
  const isSkipped = (step: SetupStep) => step.kind === 'connector' && skipped.includes(step.connector.slug);
  const open = steps.filter((step) => !step.done && !isSkipped(step));
  // A skip outlives its connector: one connected or removed since has nothing to restore.
  const hidesOpenStep = steps.some((step) => !step.done && isSkipped(step));
  const required = open.filter((step) => step.kind !== 'connector');
  const optional = open.filter((step): step is Extract<SetupStep, { kind: 'connector' }> => step.kind === 'connector');
  const finished = steps.filter((step) => step.done);
  const visible = [...open, ...finished];
  const ready = !loading && !failed && visible.length > 0;
  const complete = ready && open.length === 0;
  const view: StepView = {
    projectId,
    canConnect,
    canSetSecrets,
    slackInstallUrl: slackModeQuery.data?.oauth_available ? slackModeQuery.data.install_url : null,
    refresh,
  };

  // "Later" is the banner's one dismiss: it snoozes it for a day. "Done",
  // Escape and a click outside only close.
  const finishedOrEmpty = complete || (!loading && steps.length === 0);
  const later = () => {
    if (!finishedOrEmpty) snoozeSetupBanner(projectId);
    onClose();
  };

  return (
    <Modal
      open
      onOpenChange={(isOpen) => {
        if (!isOpen) onClose();
      }}
    >
      {/* Landscape: the "why" and the progress in a rail on the left, the work
          on the right. The rail is a lifted region (`bg-sidebar`) beside the
          white work surface, one hairline between them. */}
      <ModalContent
        variant="base"
        className="space-y-0 overflow-hidden lg:grid lg:h-[min(34rem,85vh)] lg:max-w-4xl lg:grid-cols-[17rem_1fr]"
        data-testid="workspace-setup"
      >
        <aside className="bg-sidebar flex flex-col gap-6 border-b px-6 pt-6 pb-5 lg:border-r lg:border-b-0">
          <ModalHeader className="space-y-1.5 p-0 pr-10 lg:pr-0">
            <ModalTitle className="text-xl font-medium text-balance">
              {complete ? t('completeTitle') : t('title')}
            </ModalTitle>
            <ModalDescription className="text-sm text-pretty">{complete ? t('completeDescription') : t('subtitle')}</ModalDescription>
          </ModalHeader>

          {ready ? (
            <div className="space-y-2">
              <p className="text-foreground text-sm font-medium tabular-nums">
                {t('progress', { done: finished.length, total: visible.length })}
              </p>
              <Progress
                value={(finished.length / visible.length) * 100}
                getValueLabel={() => t('progress', { done: finished.length, total: visible.length })}
                className="bg-muted h-1"
                indicatorClassName="bg-kortix-green"
              />
            </div>
          ) : null}

          <div className="mt-auto hidden items-center justify-between gap-3 lg:flex">
            <p className="text-muted-foreground min-w-0 text-sm text-pretty">{ready && !complete ? t('liveNote') : null}</p>
            <Button onClick={later}>
              {finishedOrEmpty ? t('done') : t('later')}
            </Button>
          </div>
        </aside>

        <div className="min-h-0 overflow-y-auto px-6 pt-6 pb-6 lg:pt-14">
          {loading ? (
            <ul className="grid gap-2 sm:grid-cols-2" aria-busy="true">
              {[0, 1, 2, 3].map((index) => (
                <li key={index}>
                  <Skeleton className="h-14 rounded-xl" />
                </li>
              ))}
            </ul>
          ) : failed ? (
            <ErrorState
              size="sm"
              title={t('loadFailed')}
              action={
                <Button variant="outline" onClick={refresh}>
                  {t('tryAgain')}
                </Button>
              }
            />
          ) : steps.length === 0 ? (
            <EmptyState media={<EmptyArt icon={CheckCircleIcon} />} title={t('emptyTitle')} description={t('emptyDescription')} />
          ) : (
            <div className="space-y-6">
              {required.length > 0 ? (
                <StepSection title={t('sectionOpen')} count={required.length}>
                  <ul className="grid gap-2 sm:grid-cols-2">
                    {required.map((step) => (
                      <OpenStepTile key={step.id} view={view} step={step} />
                    ))}
                  </ul>
                </StepSection>
              ) : null}
              {optional.length > 0 ? (
                <StepSection title={t('sectionOptional')} count={optional.length}>
                  <ul className="grid gap-2">
                    {optional.map((step) => (
                      <OpenStepTile key={step.id} view={view} step={step} onSkip={() => skip(step.connector.slug)} />
                    ))}
                  </ul>
                </StepSection>
              ) : null}
              {hidesOpenStep ? <Button variant="ghost" onClick={restore}>{t('showSkipped')}</Button> : null}
              {finished.length > 0 ? (
                // What is already done is one quiet line, not a second list:
                // the stack shows which, the count says how many.
                <div
                  className={cn('flex items-center gap-3', open.length > 0 && 'border-t pt-5')}
                  title={finished.map((step) => step.name).join(', ')}
                >
                  <StepLogoStack steps={finished} max={5} ringClassName="ring-background" />
                  <p className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">
                    <SolidCheckIcon className="text-kortix-green size-3.5 shrink-0" />
                    {t('doneSummary', { count: finished.length })}
                  </p>
                </div>
              ) : null}
            </div>
          )}
        </div>

        {/* Below `lg` the rail stacks on top, so its button moves under the work. */}
        <footer className="flex justify-end border-t px-6 py-3 lg:hidden">
          <Button onClick={later}>
            {finishedOrEmpty ? t('done') : t('later')}
          </Button>
        </footer>
      </ModalContent>
    </Modal>
  );
}

function StepSection({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="space-y-2.5">
      <h3 className="text-muted-foreground flex items-baseline gap-1.5 text-xs">
        {title}
        <span className="tabular-nums">{count}</span>
      </h3>
      {children}
    </section>
  );
}

/** What a step's control needs: the step and what this viewer may do with it. */
interface StepView {
  projectId: string;
  canConnect: boolean;
  canSetSecrets: boolean;
  slackInstallUrl: string | null;
  refresh: () => void;
}

/** An open step: its logo, its name, and the one control that finishes it. */
function OpenStepTile({ view, step, onSkip }: { view: StepView; step: SetupStep; onSkip?: () => void }) {
  const t = useTranslations('workspaceSetup');
  return (
    <li className="flex min-w-0 items-center gap-3 rounded-xl border py-2.5 pr-2.5 pl-3">
      <StepLogo step={step} size="md" />
      <p className={cn('text-foreground min-w-0 flex-1 truncate text-sm font-medium', step.kind === 'secret' && 'font-mono text-xs')}>
        {step.name}
      </p>
      <StepAction view={view} step={step} />
      {onSkip ? <Button variant="ghost" onClick={onSkip} aria-label={t('skipNamed', { name: step.name })}>{t('skip')}</Button> : null}
    </li>
  );
}

/**
 * The control that finishes one step, or "Done". Hidden (not disabled) when
 * the viewer may not do it.
 */
function StepAction({ view, step }: { view: StepView; step: SetupStep }) {
  const t = useTranslations('workspaceSetup');
  const copy = useStepCopy();
  if (step.done) {
    return (
      <span className="text-muted-foreground flex shrink-0 items-center gap-1.5 text-xs">
        <SolidCheckIcon className="text-kortix-green size-4 shrink-0" />
        {t('done')}
      </span>
    );
  }
  const label = copy.short(step);
  if (step.kind === 'connector') {
    return view.canConnect ? (
      <ConnectorAction
        projectId={view.projectId}
        connector={step.connector}
        name={step.name}
        broken={step.broken}
        onChanged={view.refresh}
        label={label ?? t('connect', { name: step.name })}
      />
    ) : null;
  }
  if (step.kind === 'secret') {
    return view.canSetSecrets ? (
      <SecretAction projectId={view.projectId} step={step} onChanged={view.refresh} label={label ?? t('setSecret', { name: step.name })} />
    ) : null;
  }
  return <SlackAction projectId={view.projectId} installUrl={view.slackInstallUrl} />;
}

/**
 * Connect: the shared account every agent of the workspace uses, signed in at
 * once, the same as the connector page's Add account with "Everyone". A
 * connector whose account broke opens its own page, where the account is.
 */
function ConnectorAction({
  projectId,
  connector,
  name,
  broken,
  onChanged,
  label,
}: {
  projectId: string;
  connector: AdminConnector;
  name: string;
  broken: boolean;
  onChanged: () => void;
  label: string;
}) {
  const [credential, setCredential] = useState<{ connectionId: string; owner: 'project' | 'me' } | null>(null);
  const add = useAddAccount({ projectId, connector, displayName: name, onAdded: onChanged, onCredential: setCredential });
  if (broken) {
    return (
      <Button asChild variant="outline" aria-label={label}>
        <Link href={connectorHref(projectId, connector.slug)}>{label}</Link>
      </Button>
    );
  }
  return (
    <>
      <Button
        variant="outline"
        disabled={add.pending}
        aria-busy={add.pending}
        onClick={() => add.submit({ label: add.proposedLabel(), audience: 'project', picked: { memberIds: [], groupIds: [] } })}
      >
        {label}
      </Button>
      {credential ? (
        <SetCredentialModal
          key={credential.connectionId}
          projectId={projectId}
          connector={connector}
          connectionId={credential.connectionId}
          owner={credential.owner}
          open
          onOpenChange={(open) => {
            if (!open) setCredential(null);
          }}
          onSaved={() => {
            setCredential(null);
            onChanged();
          }}
        />
      ) : null}
    </>
  );
}

function SecretAction({
  projectId,
  step,
  onChanged,
  label,
}: {
  projectId: string;
  step: Extract<SetupStep, { kind: 'secret' }>;
  onChanged: () => void;
  label: string;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        {label}
      </Button>
      <ProjectSecretDialog projectId={projectId} row={step.row} open={open} onOpenChange={setOpen} onSaved={onChanged} />
    </>
  );
}

/** One-click "Add to Slack" in a new tab when the host has the Slack app; else the Channels page, which takes a bot token. */
function SlackAction({ projectId, installUrl }: { projectId: string; installUrl: string | null }) {
  const t = useTranslations('workspaceSetup');
  return installUrl ? (
    <Button asChild variant="outline">
      <a href={installUrl} target="_blank" rel="noopener noreferrer">
        {t('addSlack')}
      </a>
    </Button>
  ) : (
    <Button asChild variant="outline">
      <Link href={`/workspaces/${projectId}/settings/connectors?scope=channels`}>{t('connectSlack')}</Link>
    </Button>
  );
}
