'use client';

import type { GitSyncState } from '@kortix/sdk';
import type { useGitSync } from '@kortix/sdk/react';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode } from 'react';
import { useTranslations as useI18nTranslations } from '../../../i18n';
import { cn } from '../../../lib/utils';
import { Badge } from '../../../primitives/badge';
import { Button } from '../../../primitives/button';
import { ConfirmDialog } from '../../../primitives/confirm-dialog';
import { SettingsRow, SettingsRowGroup } from '../../../primitives/settings-row';
import { SettingsSubsectionHeader } from '../../../primitives/settings-subsection-header';
import { Switch } from '../../../primitives/switch';
import { errorToast, successToast } from '../../../primitives/toast';
import { gitSyncLeftOutReason, gitSyncProblem, gitSyncStatus } from './git-view-helpers';

/** How often a sync that has work to do is read again: a run starts about every 20 s. */
const SYNC_WAIT_REFRESH_MS = 10_000;
const DELETES_SHOWN = 8;

type GitSync = ReturnType<typeof useGitSync>;

/**
 * GitHub sync of a workspace served from its config volume: the switch, what
 * the sync did last, and what waits for a person. The switch says who can
 * change the workspace while it is on, and turning it on asks first. The
 * server sends paths only to a viewer who may change it (`can_manage`).
 * With one tree there is no Project folder, so the copy names none.
 */
export function GitSyncSection({ sync, state, canRun, oneTree }: { sync: GitSync; state: GitSyncState; canRun: boolean; oneTree: boolean }) {
  const t = useI18nTranslations('gitSync');
  const [asking, setAsking] = useState(false);
  const { refetch } = sync;
  const { key, tone } = gitSyncStatus(state.status);
  const waiting = key === 'starting' || key === 'syncing' || key === 'retrying';
  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => void refetch(), SYNC_WAIT_REFRESH_MS);
    return () => clearInterval(timer);
  }, [waiting, refetch]);

  const code = (chunks: ReactNode) => <code className="font-mono">{chunks}</code>;
  const setEnabled = (enabled: boolean) =>
    sync.setEnabled.mutate(enabled, {
      onSuccess: () => {
        setAsking(false);
        successToast(t(enabled ? 'onToast' : 'offToast'));
      },
      onError: (error: Error) => errorToast(t('changeFailed'), { description: error.message }),
    });
  const runNow = () =>
    sync.run.mutate(undefined, {
      onSuccess: () => successToast(t('runToast')),
      onError: (error: Error) => errorToast(t('runFailed'), { description: error.message }),
    });

  const problem = state.problem && gitSyncProblem(state.problem.code);
  const warning = t(oneTree ? 'oneTree.warning' : 'warning');
  const detail: ReactNode = problem ? (
    <>
      {t(oneTree && (problem === 'folderTaken' || problem === 'tooManyFiles') ? `oneTree.${problem}` : `problem.${problem}`)}
      {/* The validator's own words name the line to fix; the server sends them only to a manager. */}
      {(problem === 'configInvalid' || problem === 'accessChange') && state.problem?.message ? <span className="mt-1 block font-mono break-words">{state.problem.message}</span> : null}
      {state.can_manage ? null : ` ${t('askManager')}`}
    </>
  ) : key === 'inSync' && state.commit_sha && state.branch ? (
    t.rich('detail.inSync', { code, commit: state.commit_sha.slice(0, 7), branch: state.branch })
  ) : (
    t(key === 'starting' ? 'detail.starting' : 'detail.syncing')
  );

  return (
    <section className="space-y-3" data-testid="git-sync">
      <SettingsSubsectionHeader title={t('title')} description={t('description')} />
      <SettingsRowGroup>
        <SettingsRow label={t('switchLabel')} description={warning}>
          <Switch
            checked={state.enabled}
            onCheckedChange={(on) => (on ? setAsking(true) : setEnabled(false))}
            disabled={!state.can_manage || sync.setEnabled.isPending}
            aria-label={t('switchLabel')}
          />
        </SettingsRow>
        {state.enabled ? (
          <SettingsRow label={t('statusLabel')} description={detail}>
            <Badge variant={tone}>{t(`status.${key}`)}</Badge>
            {canRun ? (
              <Button variant="secondary" size="sm" onClick={runNow} disabled={sync.run.isPending} aria-busy={sync.run.isPending || undefined}>
                {t('runAction')}
              </Button>
            ) : null}
          </SettingsRow>
        ) : null}
        {state.enabled && state.deletes && state.can_manage ? <WaitingDeletes sync={sync} deletes={state.deletes} /> : null}
        {state.conflicts.length > 0 ? (
          <PathList label={t('conflictsLabel')} count={state.conflicts.length} description={t('conflictsDescription')}>
            {state.conflicts.map((conflict) => (
              <PathRow key={`${conflict.path} ${conflict.created_at}`} path={conflict.path}>
                {t(`kept.${conflict.winner}`)}{' '}
                {conflict.version_id ? t('otherInVersions') : conflict.commit_sha ? t.rich('otherInCommit', { code, commit: conflict.commit_sha.slice(0, 7) }) : null}
              </PathRow>
            ))}
          </PathList>
        ) : null}
        {state.left_out.files.length > 0 ? (
          <PathList label={t('leftOutLabel')} count={state.left_out.total} description={t('leftOutDescription')}>
            {state.left_out.files.map((file) => (
              <PathRow key={file.path} path={file.path}>
                {t(`leftOut.${gitSyncLeftOutReason(file.reason)}`)}
              </PathRow>
            ))}
            {state.left_out.total > state.left_out.files.length ? (
              <li className="text-muted-foreground py-1.5 text-xs">{t('more', { count: state.left_out.total - state.left_out.files.length })}</li>
            ) : null}
          </PathList>
        ) : null}
      </SettingsRowGroup>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={t('onTitle')}
        description={
          <div className="space-y-2">
            <p>{t.rich(oneTree ? 'oneTree.onDescription' : 'onDescription', { code, branch: state.branch ?? '' })}</p>
            <p className="text-foreground">{warning}</p>
          </div>
        }
        confirmLabel={t('onAction')}
        onConfirm={() => setEnabled(true)}
        isPending={sync.setEnabled.isPending}
      />
    </section>
  );
}

/** A large delete on one side that waits: the files, and the one button that deletes them on the other side too. */
function WaitingDeletes({ sync, deletes }: { sync: GitSync; deletes: NonNullable<GitSyncState['deletes']> }) {
  const t = useI18nTranslations('gitSync');
  const [open, setOpen] = useState(false);
  const shown = deletes.paths.slice(0, DELETES_SHOWN);
  const confirm = () =>
    sync.confirmDeletes.mutate(deletes.digest, {
      onSuccess: () => {
        setOpen(false);
        successToast(t('deletesToast'));
      },
      onError: (error: Error) => errorToast(t('deletesFailed'), { description: error.message }),
    });
  return (
    <>
      <SettingsRow label={t('deletesLabel')} description={t(`deletesFrom.${deletes.from}`, { count: deletes.count, total: deletes.total })}>
        <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
          {t('deletesReview')}
        </Button>
      </SettingsRow>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t(`deletesTitle.${deletes.from}`)}
        description={
          <div className="space-y-2">
            <p>{t(`deletesKeep.${deletes.from}`)}</p>
            <ul className="space-y-0.5">
              {shown.map((path) => (
                <li key={path} className="font-mono text-xs [overflow-wrap:anywhere]">
                  {path}
                </li>
              ))}
              {deletes.count > shown.length ? <li className="text-xs">{t('more', { count: deletes.count - shown.length })}</li> : null}
            </ul>
          </div>
        }
        confirmLabel={t('deletesAction')}
        confirmVariant="destructive"
        onConfirm={confirm}
        isPending={sync.confirmDeletes.isPending}
      />
    </>
  );
}

/** A row that folds out the paths it counts. */
function PathList({ label, count, description, children }: { label: string; count: number; description: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="hover:bg-hover focus-visible:ring-ring duration-fast flex w-full items-center gap-4 px-4 py-3 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset"
      >
        <span className="min-w-0 flex-1">
          <span className="text-foreground block text-sm font-medium">{label}</span>
          <span className="text-muted-foreground block text-xs leading-normal text-balance">{description}</span>
        </span>
        <span className="text-muted-foreground text-xs tabular-nums">{count}</span>
        <CaretDownIcon className={cn('text-muted-foreground size-3 shrink-0', !open && '-rotate-90')} aria-hidden />
      </button>
      {open ? <ul className="px-4 pb-3">{children}</ul> : null}
    </div>
  );
}

function PathRow({ path, children }: { path: string; children: ReactNode }) {
  return (
    <li className="py-1.5">
      <span className="text-foreground block font-mono text-xs [overflow-wrap:anywhere]">{path}</span>
      <span className="text-muted-foreground block text-xs">{children}</span>
    </li>
  );
}
